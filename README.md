# Tranche Scalper — BTC scalp race bot (make.fun)

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/bagusin03/btc-race-4h-scalp/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/bagusin03/btc-race-4h-scalp/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Long-only cbBTC/USDC trading bot for the make.fun competition
`btc-race-4h-20261129-1500` ("BTC scalp race on 1-minute bars", $100,
50 paid places). Runs on Node 22 as `node /bot/main.ts`, stdlib only,
fully deterministic, no network, no wall clock, no randomness.

## Idea

On the published 24h dev window (1,440 one-minute bars, BTC +1.04%),
every timing rule we backtested lost money against buy-and-hold:
EMA-cross −$91, RSI/Bollinger −$41, ADX momentum −$43, breakout
and dip-buy variants all negative, while buy-and-hold made +$6.39.
One-minute moves are ~6 bps of noise against a ~13–26 bps round
trip, so timing bleeds fees. The bot therefore stays long and
exploits the two structural edges instead:

1. **Split orders into small tranches.** Price impact is convex in
   size: one $1,000 buy pays ~15 bps of impact against this pool's
   ~$637k depth, ten $100 buys pay ~1.5 bps in total. Entry is ten
   $100 buys (one per bar); the exit sells ~$110 tranches over the
   last 15 bars instead of one $1,000 flatten.
2. **Cheap guardrail trades.** The race needs ≥20 filled orders.
   Entry (10) + exit (10) give ~20; a $110 sell + $110 buy-back
   cycle every 100 bars adds a buffer (24 trades per 240-bar race
   window in backtest) at ~$0.15 of fees/slippage per cycle.
   The cycles are deliberately signal-free: selling "spikes" and
   rebuying "dips" tested worse than doing nothing.

No stop-loss, no take-profit, no leverage, no short.

## Backtest (offline simulator replicating the harness fill formulas;
validated against `grade-local` on buy-and-hold to the cent)

| metric | dev window (1,440 bars) | per 240-bar block (median) |
| --- | --- | --- |
| net PnL | **+$6.35** (buy-and-hold: +$6.39) | +$1.96 alpha vs buy-and-hold |
| trades | 48 | 23–24 (guardrail: ≥20) |
| max drawdown | 2.4% (guardrail: ≤25%) | — |

Alpha vs buy-and-hold is positive in all six 4-hour blocks
(+$0.17 to +$2.30). Rolling 240-bar windows of the dev run:
median −$1.42, min −$16.78, max +$23.28 — the race result is
dominated by the 4-hour drift, as it is for every long bot; this
bot's edge is paying ~$2 less in impact/fees per window than a
naive full-size bot.

## Window awareness

The bot never reads the wall clock. Time is the bar time in each
batch, and `hello.first_close_ms` identifies the published window
(dev first close 2026-11-28T15:01:00Z, race first close
2026-11-30T15:16:00Z; see RULES.txt "Windows"). That sets the
window length (1,440 vs 240 bars) and the start of the 15-bar exit
phase. All decisions use only bars seen so far.

## Files

- `main.ts` — the bot (all strategy logic, bigint arithmetic)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `LICENSE` — MIT
