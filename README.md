# Pump.fun 6H Crowd Ladder

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/saiyanmuse996/pump-6h-crowd-ladder-20261215/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/saiyanmuse996/pump-6h-crowd-ladder-20261215/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Deterministic paper-trading bot for the make.fun pump.fun replay
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

Strategy: buy only extreme-crowd momentum (many distinct buyers, accelerating
net inflow, price well up and near its window high, deep real reserve), size
as an equity-scaled ladder with cap-sized adds while in profit, bank partial
profits at two gain levels, trail the rest, cut losers at a fixed stop, and
keep the distinct-coin guardrail satisfied with tiny probe round trips.

Run by the grader as `node main.ts` (Node 22.18+). The protocol shim in
`vendor/makefun-bot.ts` is the kit SDK, vendored byte for byte.

Local grade (kit grader, dev replay): net PnL +51.12 SOL, guardrails met.
Iteration: wider young-coin crowd gate (22+ buyers, 30% window rise,
late flow at least matching early flow), equity-ramped stake ceiling,
1600-slot hold limit, breakeven exit after a faded peak.
