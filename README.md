# BTC Ledger Bot — make.fun bounty

[![bounty](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Qeiii87/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Qeiii87/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A paper-trading bot for [make.fun's "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) ($50 in USDC). It starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, scored on final BTC × (1 − worst drawdown).

## How it works

`main.ts` (Node 22, no dependencies) reads one JSON candle line per step from stdin and answers each line with one JSON decision (`hold`, or `buy`/`sell` with a whole percent of total holdings) before the next line arrives. See [STRATEGY.md](STRATEGY.md) for the full strategy.

- **Trend entries** — fast EMA (span 8) above slow EMA (span 32) with positive 12-step momentum opens a long, sized 50–60% of total holdings and capped at 60% per asset / 85% invested.
- **Hard exits** — whole-position sell on an EMA cross down, a 3% trailing stop from the position's peak, or a 10% take-profit; 4-step cooldown after a sell.
- **Drawdown guard** — a 5% portfolio drawdown liquidates everything and resets the peak.
- **Exact ledger** — BigInt arithmetic mirrors the grader's fill rules (0.3% fee, fills at the next open, orders with no candle at the next step rejected), so the bot's view of total holdings matches the engine's.
- **Deterministic** — no randomness, no clock, no network; the two grading runs agree line for line.

## Practice result

Graded locally with the kit's `grade-local` on the practice window (15-minute candles, 2026-12-01T00:15Z → 2026-12-04T00:00Z, 288 steps): **score 1,034,615,549,557 pBTC** (final 1,054,851,889,230 pBTC, worst drawdown 1.92%, 5 filled trades) — above the hold baseline of exactly 1,000,000,000,000 pBTC. Practice scores do not count toward the places; the final window (2026-12-11T12:15Z → 2026-12-14T12:00Z) is different data.
