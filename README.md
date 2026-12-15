[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/oy-builds/solana-hourly-bars-free-20261216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/oy-builds/solana-hourly-bars-free-20261216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

# Kestrel Rotation — Solana Hourly Bars

A trend-rotation bot for the make.fun `solana-bars-1h` replay: 72 hourly bars,
seven Solana symbols, no warm-up, long-only, 25% max weight per symbol. The
final window starts cold, so the bot earns its information inside the window:

1. **Seed** — on the first tradable bar, buy an equal 8% slice of every priced
   symbol (56% invested, 44% cash). Half in the market while still blind.
2. **Rotate every 12 bars** — score each symbol by trend strength: close vs a
   12-bar EMA, plus half its 12-bar return and a quarter of its 6-bar return.
   Keep the top 5 scoring above +0.7%, targeted at `min(24.5%, 98%/count)` of
   equity each (24.5% flat when fewer than 3 qualify). A broad uptrend ends
   ~98% invested in the strongest names; a downtrend rotates to cash.
3. **Two-bar execution** — a rebalance sells first and spends the proceeds on
   the next bar, because a sell never funds a buy in the same reply.

No intra-period stop: on hourly crypto bars a tight trailing stop sells the
wick and buys it back higher at the next rebalance. The rotation cadence and
the cash regime are the risk control. Orders carry a 300 bps slippage bound.

The strategy is a pure function of the bars seen — no clock, no randomness —
so both grading executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim, vendored
  byte-identical from the competition kit SDK

## Dev-window check (practice)

`grade-local --driver process` on the kit's dev window: net PnL −157.43 USDC
(−1.57%) against a buy-and-hold baseline of roughly −8.6% over the same
window, 38 trades, max drawdown 2.8%, guardrails met, regrade reproduced
byte for byte. Practice only — the final window is the 72 hours after entries
close.
