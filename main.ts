// Hourly bars paper-trading bot: diversified trend following with a volatility-aware
// trailing exit. Long only, deterministic, offline; it speaks the hello / batch /
// orders protocol through the vendored shim and decides purely from each bar.
//
// Design notes (written for this entry):
// - Every symbol keeps its own close history. A fast and a slow exponential average
//   are seeded from the first close so they are usable early in a short window,
//   instead of waiting for a full slow-span warm-up.
// - A symbol may be bought only when its trend is actually up: fast average above
//   the slow one by a small margin, price above the slow average, and both the
//   6-bar and 12-bar momentum positive. Candidates are ranked by a blend of
//   momentum and trend strength scaled by recent volatility, so a quiet steady
//   climber outranks a noisy spike of the same size.
// - Entries are staged: a first tranche, then a second tranche several bars later
//   if the trend is still intact. Staging limits the damage of buying the exact
//   top of a one-bar jump and keeps trade count healthy in a calm uptrend.
// - Exits are the mirror image: trend rollover, price losing the slow average, a
//   hard stop against cost, or a trailing stop from the highest close since entry
//   whose width adapts to the symbol's recent hourly volatility (clamped).
// - After an exit a short cooldown stops immediate whipsaw re-entry. Cash is a
//   position too: in a broad downtrend nothing qualifies and the bot sits out,
//   which is how it aims to beat an always-invested equal-weight basket.
// - Sizing respects the hello caps: a target weight under the per-symbol cap,
//   at most four concurrent names, orders capped per bar, sells before buys
//   (sale proceeds only fund later bars, never the same reply).

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 8;
const SLOW_SPAN = 24;
const MIN_BARS = 12;
const TREND_MARGIN = 0.003;
const MAX_NAMES = 4;
const FIRST_TRANCHE_BPS = 1300n;
const SECOND_TRANCHE_BPS = 1100n;
const TOPUP_AFTER_BARS = 5;
const COOLDOWN_BARS = 6;
const HARD_STOP = 0.95;
const MAX_SLIPPAGE_BPS = 150;

interface Track {
  closes: number[];
  fast: number;
  slow: number;
  peak: number;
  enteredAt: number;
  toppedUp: boolean;
  cooldownUntil: number;
  score: number;
  trend: number;
  mom6: number;
  mom12: number;
  vol: number;
}

const tracks = new Map<string, Track>();
let ordersSent = 0;

function emaStep(prev: number, value: number, span: number): number {
  return prev + (2 / (span + 1)) * (value - prev);
}

function observe(bar: Bar, seq: number): Track {
  const close = Number(bar.c);
  let t = tracks.get(bar.symbol);
  if (t === undefined) {
    t = {
      closes: [], fast: close, slow: close, peak: close, enteredAt: -1,
      toppedUp: false, cooldownUntil: -1, score: -Infinity, trend: 0,
      mom6: 0, mom12: 0, vol: 0.01,
    };
    tracks.set(bar.symbol, t);
  }
  t.closes.push(close);
  if (t.closes.length > 1) {
    t.fast = emaStep(t.fast, close, FAST_SPAN);
    t.slow = emaStep(t.slow, close, SLOW_SPAN);
  }
  if (close > t.peak) t.peak = close;
  const n = t.closes.length;
  const back = (k: number): number => t.closes[Math.max(0, n - 1 - k)];
  t.mom6 = close / back(6) - 1;
  t.mom12 = close / back(12) - 1;
  t.trend = t.fast / t.slow - 1;
  // Recent hourly volatility: mean absolute log return over the last 12 bars.
  let acc = 0;
  let cnt = 0;
  for (let i = Math.max(1, n - 12); i < n; i++) {
    acc += Math.abs(Math.log(t.closes[i] / t.closes[i - 1]));
    cnt++;
  }
  t.vol = cnt > 0 ? Math.max(acc / cnt, 0.0005) : 0.01;
  const raw = 0.45 * t.mom12 + 0.35 * t.mom6 + 1.2 * t.trend;
  t.score = raw / (0.01 + t.vol);
  void seq;
  return t;
}

function trendUp(t: Track): boolean {
  const close = t.closes[t.closes.length - 1];
  return (
    t.closes.length >= MIN_BARS &&
    t.trend > TREND_MARGIN &&
    t.mom6 > 0.002 &&
    t.mom12 > 0.004 &&
    close > t.slow
  );
}

function shouldExit(t: Track, valueRatio: number): boolean {
  const close = t.closes[t.closes.length - 1];
  if (valueRatio < HARD_STOP) return true;
  const trailWidth = Math.min(0.07, Math.max(0.03, 2.6 * t.vol));
  if (close < t.peak * (1 - trailWidth)) return true;
  if (t.trend < -TREND_MARGIN) return true;
  if (close < t.slow * 0.995 && t.mom6 < 0) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      observe(bar, batch.seq);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;

    const sells: SellInput[] = [];
    const selling = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      const t = tracks.get(symbol);
      if (held === undefined || t === undefined || !fresh.has(symbol)) continue;
      const ratio = held.cost > 0n ? Number(state.value(symbol, held.qty)) / Number(held.cost) : 1;
      if (shouldExit(t, ratio)) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        t.cooldownUntil = batch.seq + COOLDOWN_BARS;
        t.enteredAt = -1;
        t.toppedUp = false;
      }
    }

    // Rank fresh, unheld, up-trending symbols for new entries; held names that
    // still trend up and are due their second tranche join the same queue.
    interface Want { symbol: string; bps: bigint; score: number; isTopup: boolean }
    const wants: Want[] = [];
    let heldCount = 0;
    for (const { symbol } of state.hello.symbols) {
      const t = tracks.get(symbol);
      if (t === undefined || !fresh.has(symbol) || selling.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        heldCount++;
        if (!t.toppedUp && t.enteredAt >= 0 && batch.seq - t.enteredAt >= TOPUP_AFTER_BARS && trendUp(t)) {
          wants.push({ symbol, bps: SECOND_TRANCHE_BPS, score: t.score, isTopup: true });
        }
      } else if (batch.seq >= t.cooldownUntil && trendUp(t)) {
        wants.push({ symbol, bps: FIRST_TRANCHE_BPS, score: t.score, isTopup: false });
      }
    }
    wants.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let cash = state.cash;
    let names = heldCount;
    for (const want of wants) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (!want.isTopup && names >= Math.min(MAX_NAMES, caps.max_open_positions)) continue;
      let slice = (want.bps * state.equity) / BPS;
      const held = state.positions.get(want.symbol);
      const heldValue = held === undefined ? 0n : state.value(want.symbol, held.qty);
      const room = weightCap - heldValue;
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice < minNotional) continue;
      orders.push({ side: 'buy', symbol: want.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      const t = tracks.get(want.symbol)!;
      if (want.isTopup) {
        t.toppedUp = true;
      } else {
        names++;
        t.enteredAt = batch.seq;
        t.toppedUp = false;
        t.peak = t.closes[t.closes.length - 1];
      }
    }
    ordersSent += orders.length;
    void ordersSent;
    return orders;
  },
});
