# STRATEGY.md — BTC Ledger bot

## The market

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. Each candle line is answered with hold, or a buy or
sell of 20–100% of total holdings. Trades fill at the next candle's open and
pay a 0.3% fee. There is no shorting: the only alternatives are holding an
asset or holding BTC. The score is **final BTC × (1 − worst drawdown)**, so a
trade must earn more than it risks — a bot that trades badly scores below a bot
that simply holds 1 BTC (score exactly 1,000,000,000,000 pBTC). At least one
filled trade is required to be prize-eligible.

## The strategy: trend-following longs with hard exits

Per asset the bot keeps the history of closes and two exponential moving
averages — fast (span 24, 6 hours) and slow (span 96, 24 hours) — plus a
48-step (12-hour) momentum reading.

**Enter** (flat, at least 97 closes of history, not in cooldown, not in a
drawdown guard): fast EMA above slow EMA **and** momentum above +1% over
the last 48 closes. Size is 50% of total holdings, 60% when momentum is above
+2%. No more than 60% of holdings in any one asset and no more than 85%
invested across all three, so the bot always keeps dry powder and never
over-concentrates in a single coin.

**Add** (already holding): one pyramid buy of 30% when the trend is still
strong (fast above slow, momentum above +1%) and the position is still under
40% of total holdings.

**Exit** (holding, checked every line): sell the whole position when any of
these fires — fast EMA crosses below slow EMA; the close falls 10% under the
position's peak close (trailing stop); the close rises 20% above the entry
price (take-profit). After a sell the asset is in cooldown for 8 steps to
avoid whipsawing on the same move and bleeding fees.

**Portfolio drawdown guard:** if total holdings fall more than 5% under their
peak, the bot liquidates every position as its line arrives, then resets its
peak to the post-sale level so the guard can arm again on a fresh episode.

## Why this shape

- **Fees and fills punish churn.** Every round trip costs 0.6% plus the move
  between the signal close and the next open, so entries demand a confirmed
  trend (EMA cross *and* momentum), not a single-candle blip.
- **Drawdown is half the score.** The trailing stop, the per-asset cap, the
  invested cap and the 5% portfolio guard all exist because a 5% drawdown
  costs exactly as much score as 5% of final BTC.
- **Deterministic.** No randomness, no clock, no network: every decision is a
  pure function of the candles seen, so the two grading runs agree line for
  line. All price and ledger arithmetic is exact BigInt, mirroring the
  grader's fill rules (spend = floor(E × pct / 100), fee 9970/10000, fills at
  the next open, orders with no candle at the next step rejected).

## Assumptions about the engine (from RULES.txt)

- An order fills at the next step's opens, before any line of that step; an
  order whose asset has no candle at the next step is rejected, never deferred
  — the bot cancels such pending orders when the step advances past them.
- An order decided on the last step (step 287 of 288) never fills, so the bot
  holds there.
- A sell of 100% of holdings closes the whole position (the engine caps the
  quantity at what is held).
