# STRATEGY.md

Dual moving-average trend following on each tradable asset's BTC-quoted closes. The harness never
sends BTC's own line (it is the quote currency, always 1), so all signals are per asset: ETH, SOL, RAY.

## Signals

- Fast SMA(8) vs slow SMA(32) of the asset's BTC-quoted closes. The gap `(fast - slow) / slow` is the trend.
- Noise floor: mean absolute close-to-close change over the last 30 steps; a gap below it is never a trend.
- Trend filter: slow average rising over the last 5 steps for entries, falling for exits.

## Decisions

- **Buy** only when the gap is a real trend: at least 1% of slow (ENTRY_MIN), past the noise floor, and the
  slow average rising. 1% is worth more than three times the 0.6% fee round trip — that is the fee-awareness.
  Size: 50% of total holdings only for a 2% gap on a calm asset (noise < 30 bp/step), otherwise 25%. Never
  more than 3/4 of total holdings deployed at once; an order that would overspend the balance minus pending
  buys is skipped (the harness would reject it). A 4-step cooldown after an exit stops fee-paying churn.
- **Sell 100%** (whole position) only when a confirmed trend flip (gap negative past the noise floor with
  the slow average falling) hits a position that is losing, or the position is down 2% from its fill price.
  A winning position is never sold on noise — it rides until the trend call turns or the harness closes it.
- **Hold** otherwise, and whenever a working order is still unfilled.

## Bookkeeping

The bot mirrors the harness's integer math (BigInt): 0.3% fee on both sides, fills at the next candle's
open, pending-buy spend reserved against the balance, total holdings E valued at latest closes. Money math
is exact; indicator math is ordinary floating point on ratios. Fully deterministic — no randomness, no
clock, identical answers on identical lines (the harness runs every entry twice and requires this).

## Rationale

The window is 3 days of 15-minute candles. Trend persistence at that scale comes in a few strong moves
separated by chop that eats fees and drawdown; the score `F x (1 - D)` punishes both. Entering only on
1%+ gaps keeps the bot out of chop, quarter-sizing keeps any single mark-down small, and letting winners
ride to the end avoids paying exit fees to re-enter the same trend. Parameters were picked on the practice
window at a plateau where neighbouring values score the same (entry threshold 0.8-1.4%, MA pairs 6/24-8/32),
not at a sharp peak: the final replay is different data.
