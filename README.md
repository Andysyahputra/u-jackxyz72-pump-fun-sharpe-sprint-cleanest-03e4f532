# Steady Dip — Pump.fun Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Andysyahputra/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A Sharpe-first paper bot for pump.fun replays, built for the [make.fun](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) competition "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins".

## Strategy: "Steady Dip"

Mean-reversion dip-buy, uniform stakes, quick exits. Pump.fun curves overshoot up,
pull back a little while buyers are still present, then often grind higher. Buy the
pullback, not the breakout. Small uniform stakes and fast exits keep per-trade
variance low — exactly what hourly Sharpe rewards.

- **Entry:** mature curves only (4000+ slots), real SOL reserve in [5, 80], a
  40-slot run-up of at least 12% followed by a pullback of at least 3% from the
  high, still at least 4% above the window start, with net buy flow and at
  least 5 distinct buyers.
- **Sizing:** fixed 0.04 SOL per position, one buy only, never pyramids.
- **Exits:** take-profit +50%, stop-loss −15%, trailing stop once up 10%,
  big-sell exit on any single sell of 5+ SOL.
- **Guardrails:** tiny 0.01 SOL probe round trips keep the 20-distinct-mints
  pace on track; max 5 open positions.
- **Determinism:** fully deterministic — bigint lamports, exact rational price
  comparisons, no Date, no randomness, no network. The two grader runs
  reproduce byte for byte.

## Run

`main.ts` wires the bot: `runBot(createStrategy(DEFAULT_PARAMS))` from
`strategy.ts`, with the kit's SDK shim vendored at `vendor/makefun-bot.ts`.
