# BTC 24h race bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/Danzz01/btc-race-bot-20261201-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/Danzz01/btc-race-bot-20261201-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A bot for make.fun's `btc-race-24h-20261201-1800`: it trades Coinbase Wrapped BTC (cbBTC) minute by minute on $1,000 of paper money, for the highest net PnL over 24 hours.

## Strategy

- **Trend core:** 3 rungs ($315) on the first trend signal (EMA 12 above EMA 48 and 10-minute return above +25 bps), never sold.
- **Dip core:** 5 rungs ($525) once on a sharp 10-minute drop (return at or below −40 bps), never sold — no stop of any kind, so a dip that recovers is captured in full.
- **Idle churn (the only satellite trading):** after 14 quiet bars with the satellite flat, buy one $105 rung; exit at +35/−35 bps or after 8 bars. Entries are skipped while the estimated round-trip cost (EWMA of observed buy shortfall, doubled) runs above 25 bps.
- **Rolling guardrail:** after bar 195, if fills in the last 195 bars fall below 18, emergency mode shortens the idle wait to 10 bars, lowers take-profit to +10 bps, and shortens max hold to 3 bars.
- Long only, no leverage, deterministic (no clock, no randomness, no network). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.

## Run

```
node main.ts
```

Graded locally with the kit's `grade-local --driver process`.
