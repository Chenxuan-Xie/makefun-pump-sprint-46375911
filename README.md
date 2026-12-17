# Pump.fun 6H Paper Sprint — momentum-continuation scalper

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Chenxuan-Xie/makefun-pump-sprint-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Chenxuan-Xie/makefun-pump-sprint-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the Pump.fun 6H Paper Sprint (paper money, ranked by net PnL,
at least 20 distinct mints round-tripped, max 5 open positions, each buy
capped at 1% of the curve's real SOL reserve).

## Strategy

- **Buy proven demand, not launches**: real reserve 3–9 SOL, at least 8
  distinct buyers, buy-dominated rolling flow, price not yet vertical and
  not dumping off its peak. One entry per mint, ever.
- **Size** small — at the order cap up to 0.04 SOL, scaled down after
  equity drawdowns instead of martingaling — so a losing streak costs
  little and one runner can pay for many losers.
- **Tight buy slippage** (400 bps): fills land 2 slots after the decision,
  so if the price ran away in between the order is rejected for free
  rather than filled at the top.
- **Exit mechanically**: +35% take-profit, trailing stop after +15%,
  −18% hard stop, stale-flow exit, and a time stop. Round-trip fees are
  ~2.5% plus tx fees.
- **Pacing**: entry thresholds loosen if the distinct-mint count falls
  behind the elapsed share of the 6h window, so the 20-coin guardrail is
  met without forcing bad trades early.

## Layout

- `main.ts` — the bot (agent-fun/replay/v2).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored unmodified.

Deterministic: no clock, environment, or unseeded randomness.
