// Kestrel rotation bot for the solana-bars-1h replay (72 hourly bars, no warm-up).
//
// The final window starts cold: the first tradable batch carries one bar per symbol and
// nothing before it, so the strategy has to earn its information inside the window.
// It does that in three moves:
//
//   1. Seed (first tradable bar): buy an equal 8% slice of every priced symbol
//      (56% invested). Half in the market while still blind, half in cash: a
//      straight selloff hurts about half as much as buy-and-hold, and the cash
//      funds the first rotation without forced selling.
//   2. Rotate (every 12 bars): score each symbol by trend strength — its close
//      versus a 12-bar EMA, plus half its 12-bar return and a quarter of its
//      6-bar return. Keep the top 5 scoring above +0.7%; each is targeted at
//      min(24.5%, 98%/count) of equity (24.5% flat when fewer than 3 qualify),
//      so a broad uptrend ends ~98% invested in the strongest names, a narrow
//      one holds only what is actually rising, and a downtrend goes to cash.
//      The 24.5% cap stays under the 25% weight cap.
//   3. Two-bar execution: a rebalance first sells what is overweight or dropped;
//      the buys that spend those proceeds go out on the next bar, because a sell's
//      proceeds never fund a buy in the same reply.
//
// There is deliberately no intra-period stop: on hourly crypto bars a tight
// trailing stop sells the wick and the next rebalance buys it back higher —
// churn that cost more on the dev window than the drawdown it saved. The
// 12-bar rotation and the cash regime are the risk control. Orders use a
// 300 bps slippage bound: wide enough that a
// normal hourly open fills, tight enough to refuse a gap through a thin pool.
// Everything is a pure function of the bars seen: no clock, no randomness, so the
// two grading executions produce byte-identical action logs.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SEED_WEIGHT = 0.08;
const REBALANCE_EVERY = 12;
const TOP_N = 5;
const SCORE_THRESHOLD = 0.007;
const MAX_TARGET_WEIGHT = 0.245;
const SLIPPAGE_BPS = 300;
const MIN_TRADE_FRACTION = 0.015;
const SELL_BAND_FRACTION = 0.03; // ignore overweight drift smaller than 3% of equity

const history = new Map<string, number[]>();
let seeded = false;
let pendingTargets: Map<string, number> | null = null; // symbol -> target quote units (number)
let tradableBars = 0;

function trendScore(closes: number[]): number {
  const now = closes[closes.length - 1]!;
  let ema = closes[0]!;
  for (const close of closes.slice(1)) ema += (2 / 13) * (close - ema);
  const ret = (lookback: number): number => {
    const idx = Math.max(0, closes.length - 1 - lookback);
    return now / closes[idx]! - 1;
  };
  return now / ema - 1 + 0.5 * ret(12) + 0.25 * ret(6);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const arr = history.get(bar.symbol) ?? [];
      arr.push(close);
      history.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const valueOf = (symbol: string): number =>
      Number(state.value(symbol, state.positions.get(symbol)?.qty ?? 0n));
    const orders: OrderInput[] = [];
    const barIndex = tradableBars;
    tradableBars += 1;

    const buy = (symbol: string, spend: number, budget: { left: number }): void => {
      const amount = Math.min(Math.floor(spend), Math.floor(budget.left));
      if (amount < minNotional) return;
      budget.left -= amount;
      const order: BuyInput = {
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(amount),
        max_slippage_bps: SLIPPAGE_BPS,
      };
      orders.push(order);
    };
    const sellValue = (symbol: string, value: number): void => {
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const heldValue = valueOf(symbol);
      if (held === 0n || heldValue <= 0) return;
      const fraction = Math.min(1, value / heldValue);
      const qty = fraction >= 0.999 ? held : BigInt(Math.floor(Number(held) * fraction));
      if (qty === 0n) return;
      const order: SellInput = { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
      orders.push(order);
    };

    // Seed: equal slices of everything priced.
    if (!seeded) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      seeded = true;
      const budget = { left: cash };
      for (const symbol of priced) buy(symbol, SEED_WEIGHT * equity, budget);
      return orders;
    }

    // Second leg of a rebalance: spend yesterday's sale proceeds.
    if (pendingTargets !== null) {
      const budget = { left: cash };
      for (const [symbol, target] of pendingTargets) {
        const gap = target - valueOf(symbol);
        if (gap > MIN_TRADE_FRACTION * equity) buy(symbol, gap, budget);
      }
      pendingTargets = null;
      return orders;
    }

    const isRebalance = barIndex > 0 && barIndex % REBALANCE_EVERY === 0;

    if (!isRebalance) return orders;

    // Rebalance: score, rank, set targets.
    const scores = new Map<string, number>();
    for (const s of state.hello.symbols) {
      const closes = history.get(s.symbol);
      if (closes && closes.length >= 2) scores.set(s.symbol, trendScore(closes));
    }
    if (scores.size === 0) return [];
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const chosen = ranked.slice(0, TOP_N).filter(([, v]) => v > SCORE_THRESHOLD).map(([s]) => s);

    const targets = new Map<string, number>();
    if (chosen.length > 0) {
      const each = chosen.length >= 3
        ? Math.min(MAX_TARGET_WEIGHT, 0.98 / chosen.length)
        : MAX_TARGET_WEIGHT;
      for (const symbol of chosen) targets.set(symbol, each * equity);
    }

    let sold = false;
    for (const s of state.hello.symbols) {
      const current = valueOf(s.symbol);
      const target = targets.get(s.symbol) ?? 0;
      if (current > target + SELL_BAND_FRACTION * equity) {
        sellValue(s.symbol, current - target);
        sold = true;
      }
    }
    if (sold) {
      pendingTargets = targets;
      return orders;
    }
    const budget = { left: cash };
    for (const [symbol, target] of targets) {
      const gap = target - valueOf(symbol);
      if (gap > MIN_TRADE_FRACTION * equity) buy(symbol, gap, budget);
    }
    return orders;
  },
});
