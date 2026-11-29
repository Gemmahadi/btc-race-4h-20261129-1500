# BTC scalp race bot — deep-drawdown bounce + paced scalper

A bot for the make.fun bounty "BTC scalp race on 1-minute bars"
(`btc-race-4h-20261129-1500`). It trades cbBTC/USDC on 1-minute bars,
long only, starting from $1,000 of paper money.

## Strategy

Two parts, one bot:

1. **Bounce core (the money).** The bot stays flat through chop and buys
   full size only when the close is 200+ bps below its 240-bar high *and*
   the 10-bar return has turned up (+5 bps). It then holds with a wide
   250 bps trailing stop and a 150 bps hard stop, no timeout. Measured on
   the kit's 24-hour dev window, a drawdown past -200 bps bounces +41 bps
   over the next 30 bars on average (+91 over 60); the -150..-200 bps
   bucket shows no edge at all, which is why the threshold is 200.
2. **Paced scalper (the trade count).** The race needs at least 20 trades
   per 240 bars. The scalper buys $100 parcels when the close dips 2–5 bps
   under the 10-bar mean and exits at the mean, +8/−8 bps, or after 6 bars
   — but only while the trailing-240-bar fill count is under its target
   of 24. While the core holds, it keeps the pace by selling $105 parcels
   on strength and rebuying them at the mean. A scalp trade loses ~$0.10
   on average, so the guardrail costs ~$2 per 4-hour window.

## Measured results (grade-local, kit dev window)

- Net PnL **+$9.30**, 125 trades, max drawdown ~1.4%, guardrails met.
- On 24 standalone 4-hour blocks (the dev window plus three other 24-hour
  BTC windows from Coinbase spot data), every block clears 20 trades
  (minimum 24) and the mean block PnL is −$1.88 — the bot pays ~$2 for
  the trade count when no deep drawdown shows up, and banks the recovery
  when one does.

## Run

`node /bot/main.ts` — the grader runs it as-is. Standard library plus the
vendored `vendor/makefun-bars.ts` shim only; deterministic integer math,
no clock, no network, no randomness.
