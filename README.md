# Hourly SOL/USDC Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/funtoons/hourly-sol-20261225-v1/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/funtoons/hourly-sol-20261225-v1/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

A deterministic, offline, long-only trend-following bot for hourly bars,
entered in the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
on make.fun. Paper money only.

## Strategy

- Per symbol: fast/slow exponential averages seeded from the first close,
  6-bar and 12-bar momentum, and recent hourly volatility.
- Buy only clear uptrends (fast above slow by a margin, price above the slow
  average, positive momentum), ranked by volatility-scaled momentum/trend.
- Staged entries: a first tranche, then a second a few bars later if the
  trend is still intact; at most four names, each under the weight cap.
- Exits on trend rollover, losing the slow average, a hard stop, or a
  volatility-adaptive trailing stop from the peak close since entry.
- A short cooldown after each exit avoids whipsaw re-entry. In a broad
  downtrend nothing qualifies and the bot holds cash instead of riding an
  always-invested basket down.

## Layout

- `main.ts` — the bot (Node 22, no dependencies).
- `vendor/makefun-bars.ts` — the competition kit's protocol shim, vendored
  byte-identical; it owns the hello/batch/orders wire format.

The bot reads no clock, environment, network, or randomness: the same bars
always produce the same orders.
