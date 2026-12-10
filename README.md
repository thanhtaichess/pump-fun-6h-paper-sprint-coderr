# Pump.fun 6h Paper Sprint — breadth bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/thanhtaichess/pump-fun-6h-paper-sprint-coderr/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/thanhtaichess/pump-fun-6h-paper-sprint-coderr/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Competition: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, at most 5 open positions, 2-slot order latency).

## Strategy

- **Entry — breadth snapshot at a reserve crossing.** In the slot a coin's
  real SOL reserve first crosses 5 or 10 SOL, its lifetime distinct-buyer
  count must already clear that tier's bar (core tier: 20 buyers by the 10 SOL
  crossing), no single buy may dominate inflow, sells must be a minority, and
  the creator must not have sold. Weaker filler tiers trade at small stake to
  keep the coin count up; bars relax slightly if entry pace falls behind.
- **Sizing.** Core stake 0.12 SOL, filler 0.02 SOL, each capped by the
  harness's per-reply limit of 1% of the coin's real reserve. Each coin is
  traded at most once.
- **Exit — mechanical.** Take-profit at +40%, stop-loss at -8%, a trailing
  stop once up a third, a soft time stop for coins that do not follow
  through, and a hard time stop.

No clock, environment or randomness is read: decisions depend only on the
hello/batch/orders stream, so two runs produce identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, Node 22 type-stripping, no build).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, copied verbatim.
