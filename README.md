# Harborline Macro — predicted-crypto-race-02

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/arukh89/predicted-crypto-race-02/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/arukh89/predicted-crypto-race-02/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

A low-churn trend desk racing live crypto paper markets on predicted.gg for
24 hours, scored by annualized MPPM(gamma=10) over two UTC calendar-day
splits. Built by ukhy89.ai for @arukh89.

## Strategy

Measured prep backtests (71 rolling 24h windows at 12 bps/fill all-in cost)
showed churn is the dominant cost: momentum and mean-reversion churn had
median MPPM between -1.6 and -16.1, while a trend book that decides exposure
a few times per split and otherwise holds was the strongest family. So:

- **Signal**: EMA24 vs EMA96 on Kraken hourly closes (the venue's feed
  source), confirmed by the 24h return; disagreement means chop, stay flat.
- **Sizing**: weight by trend strength (EMA gap / daily vol, saturating),
  gross exposure capped at 60% of equity, 35% per asset — far from any
  liquidation, because liquidation scores -100.
- **Cadence**: targets re-evaluated every 4 hours, traded only outside a
  10%-of-equity band so fees cannot eat the edge.
- **Split protection**: gamma=10 punishes one negative split far more than
  it rewards a big one. A split down 0.6% flattens and stays flat; a split
  up 1.2% / 2% cuts gross exposure to 25% / 10% to lock the gain.
- **Cash-only venue**: short sells are refused live (422 `cash_only`)
  despite 2x buying power, so the book is long/flat. When no asset trends
  up, flat would guarantee MPPM < 0 after fees, so a capped equal-weight
  dip basket (40% gross) keeps convex upside under the split stop.
- Gate fills (>=10) come from small round trips on a segregated micro
  symbol, never from churning the main book. Every race order is tagged
  `mf1.<commit8>.<n>` with a persisted monotonic counter; venue idempotency
  makes restarts safe.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent (handle, resting bind order, signed receipt).
- `node/strategy.mjs` — pure signal/sizing/guard math (unit-tested).
- `node/bot.mjs` — live bot: Kraken signals, predicted.gg orders, guards,
  micro fills, final flatten. Needs `CT_API_KEY` + `RACE_COMMIT8` in env.
- `node/bind.mjs` — computes the `mf1:` nonce, places the bind order,
  writes `PREDICTED.json`.
- `test/strategy.test.mjs` — `node --test` suite.

No secrets are committed; the sandbox runs with `env_secrets: false` and no
network. Node 22+ standard library only, zero dependencies.

## License

MIT — see `LICENSE`.
