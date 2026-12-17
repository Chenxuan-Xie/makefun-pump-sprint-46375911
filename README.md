# Pump.fun 6H Paper Sprint — momentum-continuation scalper

Entry for the Pump.fun 6H Paper Sprint (paper money, ranked by net PnL,
at least 20 distinct mints round-tripped, max 5 open positions, each buy
capped at 1% of the curve's real SOL reserve).

## Strategy

- **Buy proven demand, not launches**: a coin must already be rising
  (recent and since-birth returns), with buy-dominated rolling flow,
  several distinct buyers, and a real reserve large enough that the
  order-size cap allows a meaningful stake — but not so extended that it
  is already parabolic or dumping off its peak.
- **Size** at the cap up to 0.35 SOL, scaled down after equity drawdowns
  instead of martingaling.
- **Exit mechanically**: take-profit, bank half on a strong pop then trail
  the rest, −13% hard stop, stale-flow exit, and a time stop. Round-trip
  fees are ~2.5% plus tx fees, so entries demand a move already clear of
  cost.
- **Pacing**: entry thresholds loosen if the distinct-mint count falls
  behind the elapsed share of the 6h window, so the 20-coin guardrail is
  met without forcing bad trades early.

## Layout

- `main.ts` — the bot (agent-fun/replay/v2).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored unmodified.

Deterministic: no clock, environment, or unseeded randomness.
