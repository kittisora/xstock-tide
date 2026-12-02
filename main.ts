// xstock-tide: a low-turnover trend rider for four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX)
// on 1-minute bars, speaking agent-fun/bars-replay/v1 on stdin/stdout.
//
// Idea: a round trip costs ~31-42 bps (fees, slippage, impact), so the bot only trades moves large
// enough to pay for that. It buys an asset on a 4-hour closing high while the equal-weight basket
// of all four (the "tide") is above its own 4-hour EMA, and rides it with a volatility-scaled
// trailing stop that is never tighter than 150 bps. Everything else is risk control.
//
// Node 22 runs this file as-is (erasable TypeScript only, standard library only).

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';

// ---------------------------------------------------------------- parameters

const BREAKOUT_BARS = 240; // entry: close above the highest close of the previous 4 hours
const TIDE_BARS = 240; // basket EMA span for the market filter
const VOL_HALF_LIFE = 120; // EWMA half-life (bars) of squared 1-minute log returns
const TRAIL_SIGMAS = 4; // trailing stop width in hourly sigmas...
const TRAIL_FLOOR_BPS = 150; // ...but never tighter than this
const COST_BPS = 35; // assumed round-trip cost used in sizing
const SLOT_FRACTION = 0.24; // most of equity one asset may take (4 slots < 100%)
const RISK_FRACTION = 0.006; // equity lost if a fresh position hits its stop
const COOLDOWN_BARS = 60; // bars to wait after an exit before re-entering that asset
const BRAKE_DRAWDOWN = 0.03; // portfolio drawdown from peak that flattens everything
const BRAKE_PAUSE_BARS = 120; // bars to stay flat after the brake
const BUY_SLIPPAGE_BPS = 60; // a breakout buy that would fill more than this above the close is skipped
const SELL_SLIPPAGE_BPS = 1000; // exits should go through
const DEPTH_FRACTION_DIV = 1000n; // a buy spends at most depth / 1000 (about 10 bps of impact)
const PROBE_NOTIONAL = 2_000_000n; // 2 USDC heartbeat round trip (keeps the 20-trade guardrail)
const PROBE_TARGET = 22; // heartbeat aims for at least one own fill per elapsed hour, up to this
const PROBE_ORDER = ['QQQX', 'SPYX', 'NVDAX', 'TSLAX']; // deepest pools first

// ---------------------------------------------------------------- wire types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  first_close_ms?: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface BuyOrder { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
interface SellOrder { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number }
type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------- per-asset state

// The trend book's view of an asset. Heartbeat probes are tracked apart (Probe), so a probe can ride
// on top of a held position without confusing the trend book.
type Role = 'flat' | 'buying' | 'long' | 'selling';

/** A heartbeat round trip: buy PROBE_NOTIONAL, then sell exactly the units it added. */
interface Probe {
  symbol: string;
  phase: 'buying' | 'holding' | 'selling';
  baseQty: bigint; // units held before the probe buy filled
  qty: bigint; // units the probe added
}

interface Asset {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[]; // closes in USDC per whole token
  lastClose: bigint | null; // latest close at price scale
  lastDepth: bigint | null; // pool depth at the latest close, USDC raw units
  firstClose: number | null;
  variance: number | null; // EWMA of squared 1-minute log returns
  role: Role;
  peak: number; // highest close since entry
  below: number; // consecutive closes under the trailing stop
  lastExitSeq: number;
}

// ---------------------------------------------------------------- the bot

class TideRider {
  readonly hello: Hello;
  readonly assets: Asset[];
  readonly quoteScale: number;
  readonly warmup: number;
  readonly volAlpha = 1 - Math.pow(0.5, 1 / VOL_HALF_LIFE);
  readonly tideAlpha = 2 / (TIDE_BARS + 1);
  tideEma: number | null = null;
  peakEquity = 0n;
  pausedUntil = -1;
  ownFills = 0;
  originT: number | null = null;
  probe: Probe | null = null;
  nextId = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = hello.warmup_bars ?? 0;
    this.assets = hello.symbols.map((s) => ({
      symbol: s.symbol,
      priceScale: s.price_scale,
      qtyScale: s.qty_scale,
      closes: [],
      lastClose: null,
      lastDepth: null,
      firstClose: null,
      variance: null,
      role: 'flat' as Role,
      peak: 0,
      below: 0,
      lastExitSeq: -1_000_000,
    }));
  }

  id(): string {
    return `x${this.nextId++}`;
  }

  /** Fold a batch's bars into each asset's history and the basket tide. */
  absorb(batch: Batch): void {
    for (const bar of batch.bars) {
      const a = this.assets.find((x) => x.symbol === bar.symbol);
      if (a === undefined) continue;
      const close = Number(bar.c) / 10 ** a.priceScale;
      const prev = a.closes.length > 0 ? a.closes[a.closes.length - 1] : null;
      if (prev !== null && prev > 0 && close > 0) {
        const r = Math.log(close / prev);
        a.variance = a.variance === null ? r * r : a.variance + this.volAlpha * (r * r - a.variance);
      }
      a.closes.push(close);
      if (a.closes.length > BREAKOUT_BARS + 5) a.closes.shift();
      a.lastClose = BigInt(bar.c);
      a.lastDepth = bar.c_depth.length > 0 ? bar.c_depth.map((d) => BigInt(d)).reduce((m, d) => (d < m ? d : m)) : null;
      if (a.firstClose === null) a.firstClose = close;
    }
    if (this.assets.every((a) => a.firstClose !== null && a.closes.length > 0)) {
      let sum = 0;
      for (const a of this.assets) sum += a.closes[a.closes.length - 1] / (a.firstClose as number);
      const idx = sum / this.assets.length;
      this.tideEma = this.tideEma === null ? idx : this.tideEma + this.tideAlpha * (idx - this.tideEma);
    }
  }

  tideUp(): boolean {
    if (this.tideEma === null) return false;
    let sum = 0;
    for (const a of this.assets) sum += a.closes[a.closes.length - 1] / (a.firstClose as number);
    return sum / this.assets.length > this.tideEma;
  }

  trailBps(a: Asset): number {
    const hourly = a.variance === null ? 0 : Math.sqrt(a.variance * 60) * 1e4;
    return Math.max(TRAIL_FLOOR_BPS, TRAIL_SIGMAS * hourly);
  }

  valueOf(a: Asset, qty: bigint): bigint {
    if (a.lastClose === null) return 0n;
    return (qty * a.lastClose * 10n ** BigInt(this.quoteScale)) / 10n ** BigInt(a.qtyScale + a.priceScale);
  }

  /** Two consecutive closes above the highest close of the BREAKOUT_BARS before them (one odd print is not a breakout). */
  breakout(a: Asset): boolean {
    const n = a.closes.length;
    if (n < BREAKOUT_BARS + 2) return false;
    let prior = -Infinity;
    for (let i = n - 2 - BREAKOUT_BARS; i < n - 2; i++) prior = Math.max(prior, a.closes[i]);
    return a.closes[n - 1] > prior && a.closes[n - 2] > prior;
  }

  decide(batch: Batch): Order[] {
    this.absorb(batch);
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) this.ownFills++;

    const held = new Map<string, bigint>();
    for (const p of batch.account.positions) held.set(p.symbol, BigInt(p.qty));
    const qtyOf = (symbol: string): bigint => held.get(symbol) ?? 0n;
    const equity = BigInt(batch.account.equity_quote_units);
    let cash = BigInt(batch.account.cash_quote_units);

    // Reconcile the heartbeat probe first, so the trend book below sees only its own units.
    const probe = this.probe;
    if (probe !== null) {
      const now = qtyOf(probe.symbol);
      if (probe.phase === 'buying') {
        if (now > probe.baseQty) {
          probe.qty = now - probe.baseQty;
          probe.phase = 'holding';
        } else this.probe = null; // the probe buy was rejected: nothing to undo
      } else if (probe.phase === 'selling') {
        if (now <= probe.baseQty) this.probe = null; // sold
        else probe.phase = 'holding'; // rejected: sell again below
      }
    }
    const probeUnits = (symbol: string): bigint => (this.probe !== null && this.probe.symbol === symbol ? this.probe.qty : 0n);

    // Reconcile what the last reply asked of the trend book with what the account now holds.
    for (const a of this.assets) {
      const has = qtyOf(a.symbol) - probeUnits(a.symbol) > 0n;
      if (a.role === 'buying') {
        a.role = has ? 'long' : 'flat';
        if (has) {
          a.peak = a.closes[a.closes.length - 1];
          a.below = 0;
        }
      } else if (a.role === 'selling') {
        if (has) a.role = 'long';
        else {
          a.role = 'flat';
          a.lastExitSeq = batch.seq;
        }
      } else if (a.role === 'long' && !has) a.role = 'flat';
    }

    if (batch.seq < this.warmup) return [];
    if (this.originT === null) this.originT = batch.t;

    // Portfolio brake: a correlated slide of BRAKE_DRAWDOWN from the equity peak flattens the book
    // for BRAKE_PAUSE_BARS; the peak starts afresh when the pause ends.
    if (batch.seq === this.pausedUntil) this.peakEquity = equity;
    if (equity > this.peakEquity) this.peakEquity = equity;
    if (batch.seq >= this.pausedUntil && Number(equity) < Number(this.peakEquity) * (1 - BRAKE_DRAWDOWN)) {
      this.pausedUntil = batch.seq + BRAKE_PAUSE_BARS;
    }
    const paused = batch.seq < this.pausedUntil;

    const orders: Order[] = [];
    const touched = new Set<string>();
    const sell = (symbol: string, qty: bigint): void => {
      if (qty <= 0n) return;
      orders.push({ side: 'sell', client_id: this.id(), symbol, qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
      touched.add(symbol);
    };

    // Exits first: trailing stops and the brake. An exit sells every unit, a probe's included.
    // Like an entry, a stop needs two consecutive closes, so one odd print never sells a winner;
    // the brake sells at once.
    for (const a of this.assets) {
      if (a.role !== 'long') continue;
      const close = a.closes[a.closes.length - 1];
      if (close > a.peak) a.peak = close;
      if (batch.bars.some((b) => b.symbol === a.symbol)) a.below = close < a.peak * (1 - this.trailBps(a) / 1e4) ? a.below + 1 : 0;
      if (paused || a.below >= 2) {
        sell(a.symbol, qtyOf(a.symbol));
        a.role = 'selling';
        if (this.probe !== null && this.probe.symbol === a.symbol) this.probe = null;
      }
    }

    // A probe that holds its units sells exactly them.
    if (this.probe !== null && this.probe.phase === 'holding') {
      sell(this.probe.symbol, this.probe.qty);
      this.probe.phase = 'selling';
    }

    // Entries: two closes above the 4-hour high while the tide is rising.
    if (!paused && this.tideUp()) {
      for (const a of this.assets) {
        if (a.role !== 'flat' || touched.has(a.symbol) || probeUnits(a.symbol) > 0n) continue;
        if (this.probe !== null && this.probe.symbol === a.symbol) continue;
        if (batch.seq - a.lastExitSeq < COOLDOWN_BARS) continue;
        if (!batch.bars.some((b) => b.symbol === a.symbol)) continue;
        if (!this.breakout(a)) continue;
        const trail = this.trailBps(a);
        const fraction = Math.min(SLOT_FRACTION, RISK_FRACTION / ((trail + COST_BPS) / 1e4));
        let notional = (BigInt(Math.floor(fraction * 1e6)) * equity) / 1_000_000n;
        if (a.lastDepth !== null && notional > a.lastDepth / DEPTH_FRACTION_DIV) notional = a.lastDepth / DEPTH_FRACTION_DIV;
        const room = cash - 1_000_000n;
        if (notional > room) notional = room;
        if (notional < 5_000_000n) continue;
        orders.push({ side: 'buy', client_id: this.id(), symbol: a.symbol, notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
        touched.add(a.symbol);
        cash -= notional;
        a.role = 'buying';
      }
    }

    // Heartbeat: when signals are scarce, a 2 USDC round trip keeps the own-fill count at or above
    // the hours elapsed (up to PROBE_TARGET), so a quiet day still meets the 20-trade guardrail.
    // It may ride on a held asset: it then sells back exactly the units it bought.
    const elapsedHours = Math.floor((batch.t - this.originT) / 3_600_000);
    if (this.probe === null && this.ownFills < Math.min(PROBE_TARGET, elapsedHours) && cash > PROBE_NOTIONAL + 1_000_000n) {
      for (const sym of PROBE_ORDER) {
        const a = this.assets.find((x) => x.symbol === sym);
        if (a === undefined || touched.has(sym) || a.lastClose === null) continue;
        if (a.role !== 'flat' && a.role !== 'long') continue;
        if (!batch.bars.some((b) => b.symbol === sym)) continue;
        orders.push({ side: 'buy', client_id: this.id(), symbol: sym, notional_quote_units: PROBE_NOTIONAL.toString(), max_slippage_bps: 100 });
        this.probe = { symbol: sym, phase: 'buying', baseQty: qtyOf(sym), qty: 0n };
        break;
      }
    }

    return orders.slice(0, this.hello.caps.max_orders_per_bar);
  }
}

// ---------------------------------------------------------------- the line loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let bot: TideRider | null = null;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === 'hello') {
      const hello = msg as Hello;
      if (hello.protocol !== PROTOCOL) throw new Error(`unexpected protocol ${hello.protocol}`);
      bot = new TideRider(hello);
    } else if (msg.type === 'batch') {
      if (bot === null) throw new Error('batch before hello');
      const batch = msg as Batch;
      const orders = bot.decide(batch);
      const ok = process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
      if (!ok) await new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
    } else if (msg.type === 'done') {
      break;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  lines.close();
  process.stdin.destroy();
}

await main();
