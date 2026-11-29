// Tranche Scalper: a long-only cbBTC/USDC bot for the make.fun BTC scalp race
// (agent-fun/bars-replay/v1, 1-minute bars, $1,000 paper start).
//
// The hello, batch, orders and bar protocol is spoken by the kit SDK shim in
// vendor/makefun-bars.ts (byte-for-byte copy of the kit file).
//
// Strategy, found by offline backtesting on the published dev window
// (see README.md for the numbers):
//   * Stay long, almost always fully invested. On this 1-minute data every
//     timing rule we tested (EMA cross, RSI/Bollinger, ADX momentum,
//     breakout, dip-buy at full size) lost money against buy-and-hold:
//     the 1-minute moves are ~6 bps of noise against a ~13-26 bps round
//     trip, so timing bleeds fees. The only reliable edges are structural:
//   * Split every order into small tranches. Price impact is convex in
//     size: one $1,000 buy pays ~15 bps of impact against this pool's
//     ~$637k depth, ten $100 buys pay ~1.5 bps in total. So the $1,000
//     entry is ten $100 buys, one per bar, and the exit is ten ~$110
//     sells over the last bars instead of one $1,000 flatten.
//   * Guardrail trades: the race needs >= 20 filled orders. Entry (10)
//     plus exit (10) already give ~20, and a $110 sell + $110 buy-back
//     cycle every 100 bars adds a buffer (24 trades per 240-bar race
//     window in backtest) at ~$0.15 of fees/slippage per cycle. The
//     cycles are signal-free on purpose: selling "spikes" and rebuying
//     "dips" tested worse than doing nothing, because 1-minute spikes
//     keep running and the rebuy lands higher. A cycle is never started
//     (and a pending buy-back never executed) once the exit phase has
//     begun: rebuying there would just be sold off again a bar later.
//   * No stop-loss, no take-profit, no leverage, no short. The dev
//     window's max drawdown for this bot is ~2.4%, far under the 25%
//     guardrail.
//
// Window awareness: the bot never reads the wall clock. Time is the bar
// time in each batch, and hello.first_close_ms tells which published
// window is being replayed: the dev window opens 2026-11-28T15:01:00Z
// (first close) and the race window 2026-11-30T15:16:00Z (RULES.txt,
// "Windows"). The cut between them is 2026-11-29T15:01:00Z. That sets
// the window length (1,440 bars dev, 240 bars race) and therefore when
// the 15-bar exit phase starts. Everything else is decided from bars
// seen so far only.
//
// Determinism: all arithmetic is bigint, there is no randomness, no
// Date, no environment read, no network, no file access. Two runs on
// the same bars produce byte-identical action logs.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE_BUY = 100_000_000n; // 100 USDC, in micro-USDC (quote units)
const CYCLE_VALUE = 110_000_000n; // 110 USDC worth per guardrail sell/buy-back
const MIN_CASH_BUY = 100_000_000n; // a buy must spend at least 100 USDC
const MAX_SLIPPAGE_BPS = 10_000; // fills land at the next open; the 1-bar gap is ~2 bps, so never bind
const ENTRY_TRANCHES = 10;
const CYCLE_EVERY = 100; // bars between guardrail cycles
const EXIT_SPAN = 15; // bars over which the position is sold off at the end
const DEV_BARS = 1440;
const RACE_BARS = 240;
// First close of the dev window is 2026-11-28T15:01:00Z, of the race window
// 2026-11-30T15:16:00Z. The cut sits a day after the dev open, a day
// before the race open, so either window is identified unambiguously.
const WINDOW_CUT_MS = 1795964460000;

let totalBars = DEV_BARS;
let entryFilled = 0;
let nextCycle = CYCLE_EVERY;
let pendingBuyback = false;
let entrySeq = 0;
let cycleSeq = 0;
let exitSeq = 0;

/** Quantity (raw units, qty_scale) worth `value` micro-USDC at `close`. */
function qtyForValue(state: BarsState, value: bigint, close: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num =
    value *
    10n ** BigInt(s.qty_scale + s.price_scale);
  const den = close * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

await runBars({
  onHello(state) {
    totalBars =
      state.hello.first_close_ms < WINDOW_CUT_MS ? DEV_BARS : RACE_BARS;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Scored bar index (0-based). Warm-up batches, if any, are skipped:
    // orders decided on them are rejected, and the entry counters below
    // only advance on filled orders, so a rejected entry buy is retried.
    const i = batch.seq - state.warmupBars;
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.client_id.startsWith('e')) {
        entryFilled += 1;
      }
    }

    // 1) A guardrail buy-back decided on the previous bar. Never rebuy
    // once the exit phase has begun: the position is being sold off
    // anyway, so the buy-back would just be sold again a bar later.
    if (pendingBuyback) {
      pendingBuyback = false;
      if (i >= totalBars - EXIT_SPAN) return [];
      if (state.cash >= MIN_CASH_BUY) {
        const amount = state.cash < CYCLE_VALUE ? state.cash : CYCLE_VALUE;
        cycleSeq += 1;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `b${cycleSeq}`,
          } satisfies BuyInput,
        ];
      }
      return [];
    }

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL);
    const posValue =
      held === undefined ? 0n : state.value(SYMBOL, held.qty, close);

    // 2) Exit phase: sell the position off in ~$110 tranches over the
    // last EXIT_SPAN bars, so the automatic flatten at the last close
    // only has to sell a small remainder. A remainder under $110 is
    // sold whole (emptying a position is exempt from the $100 minimum).
    if (i >= totalBars - EXIT_SPAN && held !== undefined) {
      exitSeq += 1;
      if (posValue >= CYCLE_VALUE) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: qtyForValue(state, CYCLE_VALUE, close),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `x${exitSeq}`,
          } satisfies SellInput,
        ];
      }
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `x${exitSeq}`,
        } satisfies SellInput,
      ];
    }

    // 3) Entry: ten $100 buys, one per bar, starting on the first bar.
    if (entryFilled < ENTRY_TRANCHES && state.cash >= TRANCHE_BUY) {
      entrySeq += 1;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: TRANCHE_BUY,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `e${entrySeq}`,
        } satisfies BuyInput,
      ];
    }

    // 4) Guardrail cycle: sell ~$110, buy it back on the next bar.
    // Only start one whose buy-back bar still falls before the exit
    // phase, so a cycle can never straddle the exit.
    if (
      i >= nextCycle &&
      i + 1 < totalBars - EXIT_SPAN &&
      posValue > 160_000_000n
    ) {
      nextCycle = i + CYCLE_EVERY;
      pendingBuyback = true;
      cycleSeq += 1;
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: qtyForValue(state, CYCLE_VALUE, close),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `s${cycleSeq}`,
        } satisfies SellInput,
      ];
    }

    // 5) Sweep: if cash of at least $100 is ever left idle outside the
    // exit phase (e.g. a buy-back was rejected), put it back to work.
    if (
      state.cash >= MIN_CASH_BUY &&
      held !== undefined &&
      i < totalBars - EXIT_SPAN
    ) {
      const amount = state.cash < CYCLE_VALUE ? state.cash : CYCLE_VALUE;
      cycleSeq += 1;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `b${cycleSeq}`,
        } satisfies BuyInput,
      ];
    }

    return [];
  },
});
