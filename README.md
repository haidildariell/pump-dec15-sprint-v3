# Pump.fun 6H Paper Sprint Bot — Pullback Survivor Ladder

Entry for the make.fun bounty [Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v3/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v3/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

## Strategy

Deterministic paper-trading bot for the `pumpfun-replay` template
(agent-fun/replay/v2), built for make.fun. Chasing broad-demand momentum at
confirmation time buys the top once 2-slot latency and fees are paid, so this
bot trades the other side of the same coins: survivors (hundreds of trades,
deep real reserve, many distinct buyers) that pull back hard over a few slots
while buy flow is already recovering.

- Entry at the per-batch reserve cap with a near-limit slippage setting
  (rejected orders cost nothing).
- Ladder adds in tranches while price stays near or below average cost,
  scaling proven positions up to a capped share of equity.
- Staged harvest at multiples, trailing stop, hard stop, time/idle stops.
- Equity breaker shrinks size after drawdown.
- A small filler sleeve with the same signal shape at tiny size keeps the
  20-coin round-trip bar met.

No network, no external files, no clock, no randomness: the same input always
produces the same orders.

## Layout

- `main.ts` — the whole strategy (authored for this bounty).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as-is.
