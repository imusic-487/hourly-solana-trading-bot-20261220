// Hourly Solana mean-reversion bot for agent-fun/bars-replay/v1.
// Wire protocol (implemented here, no vendored code): read newline JSON on stdin -
// one hello, then batch messages each carrying bars/fills/account, then done.
// Answer every batch with exactly one reply line {type:"reply",seq,orders}.
// Orders decided on a bar fill at the next bar open, so signals use closes only.
//
// Why this strategy: on hourly crypto bars, chasing 6-24h momentum whipsaws
// badly in choppy/down markets (buy the bounce, stop out on the next leg down,
// pay 15bps a side each time), while buying sharp deviations below a slow EMA
// and selling the snap back to the mean harvests the oscillation and mostly
// sits in cash during a broad selloff. Entries therefore always buy weakness:
//  - Enter when a symbol closes ~2.8% below its EMA16, most-oversold first,
//    18% of equity each, at most ~72% invested in total, cash buffer kept.
//  - Exit on snap-back (price back to/above the EMA), +4.5% take-profit,
//    -4.5% hard stop, or a 30-bar time stop, whichever comes first.
//  - Let winners run in a confirmed strong regime (median 24h momentum > 2%
//    and most symbols above their EMA24): exits widen to +10% / +3% above
//    the EMA with a trailing stop, so a trending final window is not sold
//    out of at the first bounce. Entries still only buy dips, never chase.
//  - Short-window safeguards: the EMA period adapts when history is short
//    (little/no warmup), and if fills are scarce late in the run the entry
//    deviation loosens in steps so the >=8 trades guardrail is met.
// Deterministic: no clock, no randomness, no network, no environment reads.
import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Pos[]; equity_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const SLIPPAGE_BPS = 600; // generous vs 5bps modelled + pool impact, avoids max_slippage rejects
const MIN_TRADE_USDC = 25; // far above the 1 USDC minimum; dust trades only pay fees
const ENTRY_DEV = -0.028; // close this far below EMA16 counts as oversold
const POSITION_WEIGHT = 0.18;
const MAX_INVESTED = 0.72;
const TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.045;
const MAX_HOLD_BARS = 30;
const EXIT_COOLDOWN = 3;

let symbols: Sym[] = [];
let warmupBars = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>(); // close price in USDC per symbol, oldest first
const peakSinceEntry = new Map<string, number>();
const entrySeq = new Map<string, number>();
const lastExitSeq = new Map<string, number>();
let orderCounter = 0;
let filledTrades = 0;

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

// Deviation of the latest close from its EMA; period adapts to short history.
function deviation(hist: number[], period: number): number | null {
  if (hist.length < 5) return null;
  const p = Math.min(period, hist.length - 1);
  const mean = ema(hist.slice(-(p * 3)), p);
  return mean > 0 ? hist[hist.length - 1]! / mean - 1 : null;
}

function momentum(hist: number[], hours: number): number | null {
  if (hist.length <= hours) return null;
  const then = hist[hist.length - 1 - hours]!;
  return then > 0 ? hist[hist.length - 1]! / then - 1 : null;
}

// Strong-regime test for letting winners run: broad, persistent strength.
function strongRegime(): boolean {
  const moms: number[] = [];
  let aboveSlow = 0;
  let counted = 0;
  for (const s of symbols) {
    const hist = closes.get(s.symbol) ?? [];
    const m24 = momentum(hist, 24);
    if (m24 !== null) moms.push(m24);
    const dev24 = deviation(hist, 24);
    if (dev24 !== null) {
      counted += 1;
      if (dev24 > 0) aboveSlow += 1;
    }
  }
  if (moms.length < 4 || counted < 4) return false;
  moms.sort((a, b) => a - b);
  const median = moms[Math.floor(moms.length / 2)]!;
  return median > 0.02 && aboveSlow >= 5;
}

function decide(seq: number, account: Account): Order[] {
  const orders: Order[] = [];
  if (seq < warmupBars) return orders; // orders on warmup bars are rejected
  const tradeSeq = seq - warmupBars;
  const equity = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
  const cash = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
  if (!(equity > 0)) return orders;

  const posBySymbol = new Map<string, { qty: bigint; value: number; entry: number }>();
  for (const p of account.positions) {
    const meta = symbols.find((s) => s.symbol === p.symbol);
    const hist = closes.get(p.symbol) ?? [];
    if (!meta || hist.length === 0) continue;
    const qtyUnits = Number(BigInt(p.qty)) / 10 ** meta.qty_scale;
    const price = hist[hist.length - 1]!;
    const cost = Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale;
    posBySymbol.set(p.symbol, {
      qty: BigInt(p.qty),
      value: qtyUnits * price,
      entry: qtyUnits > 0 ? cost / qtyUnits : price,
    });
    if (!entrySeq.has(p.symbol)) entrySeq.set(p.symbol, seq);
    const peak = peakSinceEntry.get(p.symbol);
    if (peak === undefined || price > peak) peakSinceEntry.set(p.symbol, price);
  }
  for (const sym of [...peakSinceEntry.keys()]) {
    if (!posBySymbol.has(sym)) {
      peakSinceEntry.delete(sym);
      entrySeq.delete(sym);
    }
  }

  const bull = strongRegime();

  // 1) Exits first, every bar. In a strong regime the snap-back exit widens
  //    and a trailing stop replaces the fixed take-profit.
  let invested = 0;
  for (const [symbol, pos] of posBySymbol.entries()) {
    const hist = closes.get(symbol) ?? [];
    const price = hist[hist.length - 1]!;
    const dev = deviation(hist, 16) ?? 0;
    const gain = pos.entry > 0 ? price / pos.entry - 1 : 0;
    const held = seq - (entrySeq.get(symbol) ?? seq);
    const peak = peakSinceEntry.get(symbol) ?? price;
    const trailingHit = bull && peak > pos.entry * 1.04 && price / peak - 1 < -0.035;
    const takeProfit = bull ? 0.1 : TAKE_PROFIT;
    const exitDev = bull ? 0.03 : 0.002;
    const maxHold = bull ? 72 : MAX_HOLD_BARS;
    if (gain >= takeProfit || gain <= STOP_LOSS || dev > exitDev || held >= maxHold || trailingHit) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      lastExitSeq.set(symbol, seq);
    } else {
      invested += pos.value;
    }
  }

  // 2) Entries: most-oversold first, respecting the invested budget, the
  //    per-symbol weight, cash on hand (sell proceeds settle next bar, so
  //    they cannot fund these buys), and a short post-exit cooldown.
  //    Entry deviation loosens late if fills are scarce (guardrail safety).
  let entryDev = ENTRY_DEV;
  let weight = POSITION_WEIGHT;
  if (tradeSeq >= 60 && filledTrades < 8) {
    entryDev = -0.014;
    weight = 0.09;
  } else if (tradeSeq >= 44 && filledTrades < 6) {
    entryDev = -0.02;
    weight = 0.11;
  }
  const candidates: Array<{ symbol: string; dev: number }> = [];
  for (const s of symbols) {
    if (posBySymbol.has(s.symbol)) continue;
    if (seq - (lastExitSeq.get(s.symbol) ?? -999) < EXIT_COOLDOWN) continue;
    const dev = deviation(closes.get(s.symbol) ?? [], 16);
    if (dev !== null && dev < entryDev) candidates.push({ symbol: s.symbol, dev });
  }
  candidates.sort((a, b) => a.dev - b.dev || (a.symbol < b.symbol ? -1 : 1));
  let cashLeft = cash * 0.985;
  for (const c of candidates) {
    const spend = Math.min(weight * equity, MAX_INVESTED * equity - invested, cashLeft);
    if (spend < MIN_TRADE_USDC) break;
    orders.push({
      side: 'buy', client_id: nextId(), symbol: c.symbol,
      notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    invested += spend;
    cashLeft -= spend;
  }
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === 'hello') {
      symbols = msg.symbols as Sym[];
      warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
      quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
      for (const s of symbols) closes.set(s.symbol, []);
    } else if (msg.type === 'batch') {
      const bars = msg.bars as Bar[];
      for (const bar of bars) {
        const meta = symbols.find((s) => s.symbol === bar.symbol);
        if (!meta) continue;
        const hist = closes.get(bar.symbol) ?? [];
        hist.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
        if (hist.length > 240) hist.shift();
        closes.set(bar.symbol, hist);
      }
      const fills = msg.fills as Array<{ status: string }>;
      for (const f of fills) if (f.status === 'filled') filledTrades += 1;
      const orders = decide(msg.seq as number, msg.account as Account);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
