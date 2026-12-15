# Pump.fun 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Collapse-body/pump-fun-6h-paper-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Collapse-body/pump-fun-6h-paper-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the Make.fun bounty
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750):
a deterministic paper-trading bot for the `pumpfun-replay` template
(`agent-fun/replay/v2`), trading 10 SOL of paper money over a 6-hour
Pump.fun bonding-curve replay, ranked by net PnL after fees.

## Strategy

- **Confirmed momentum on strong curves only.** A curve must already hold
  15-60 SOL of real reserve and be a few minutes old (fresh/weak curves mostly
  bleed fees into dumps), and its recent tape must show broad, accelerating
  buy pressure: several distinct buyers, at least 3 SOL of net inflow in about
  16 seconds, price rising but not vertical, still near its short-window
  high, sell pressure contained, and no single wallet dominating the buys.
- **Pyramided sizing.** The first buy is small; size is added in steps only
  while the price keeps stepping up and net flow stays positive, capped per
  position and in total exposure. False starts stay cheap, runners get size.
- **Mechanical, tight exits.** This is a scalp: take profit at +12% versus
  cost, hard stop at -6%, an 8% trailing stop once up 2%, a half scale-out on
  a big spike, flow-fade and big-sell exits, a dead-curve exit, and a
  ~100-second time cap.
- **Guardrail pacing.** Tiny buy-then-sell probes on liquid curves keep the
  run above the 20-coin / 0.01 SOL round-trip minimum when the main strategy
  lags the clock; new entries stop and everything flattens near the end of
  the 6-hour window.

Deterministic by construction: no clock, no environment, no randomness; all
timing comes from batch slots and event block times.

## Layout

- `main.ts` — the strategy (the entrypoint the grader runs as `node main.ts`)
- `vendor/makefun-bot.ts` — the official SDK shim, copied unchanged from the kit
- `LICENSE` — MIT

Paper money only; no real funds are traded and no secrets are used.
