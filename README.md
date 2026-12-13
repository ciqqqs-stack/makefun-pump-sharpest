# Pump.fun Paper Sprint: Sharpest 6h Trader

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ciqqqs-stack/makefun-pump-sharpest/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ciqqqs-stack/makefun-pump-sharpest/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun **Pump.fun Paper Sprint: Sharpest 6h
Trader Wins** competition (`pumpfun-replay/v2` harness). It starts with 10 SOL
of paper money, trades pump.fun bonding-curve mints on a 6-hour replay of chain
data recorded after entries close, and is ranked on net PnL after fees. It must
finish above holding cash, complete a ≥0.01 SOL round trip on at least 20
coins, and keep maximum drawdown at or below 50%.

## Strategy

The core observation is that **downside on a fresh bonding curve is
mechanically bounded, upside is not**. The virtual SOL reserve starts near
30 SOL, so a coin bought while its real reserve is only 1–6 SOL can fall at
most to roughly its launch price — a bounded ~7–30% loss — even if every other
holder exits. If the coin keeps attracting buyers, the same position is worth a
multiple. The expensive mistake is chasing: entering after the reserve has
already run to 15+ SOL (where the floor is 50%+ below entry), or averaging up
into a vertical move, destroys that asymmetry — and with 2-slot fill latency,
exits gap straight through tight stops in a cascade.

So the bot trades one sleeve, patiently:

- **Entry — young, broad, buy-dominated, creator not selling.** Only coins
  ≤400 slots old (about 2–3 minutes) with 1–6 SOL of real reserve, at least 6
  distinct buyers, buy volume ≥70% of the last 300 slots, and no sell from the
  coin's creator. First buy is at most 0.06 SOL (and never above the harness
  per-reply cap of 1% of real reserve), with an 800 bps slippage limit so a
  spike during the fill latency is refused rather than chased.
- **Accumulation without chasing.** Because the per-reply cap makes a single
  early buy small, the position is built in up to 6 slices toward a 0.20 SOL
  target — but only while the price is within +10% of the first fill, the
  reserve is still ≤8 SOL, flow is still buy-dominated, and the creator still
  has not sold. Averaging up into a spike was the single biggest loss source in
  simulation; the price ceiling is the guard against it.
- **Exits — let winners run, recycle stalls.** Hard stop at −30% of cost
  (near the curve floor for these entries). Once a position is up +50%, a
  trailing exit sells on a 30% give-back from the peak — wide, because tight
  trails scalp the exact tail that pays for all the bounded losses. Positions
  that have not gained +25% after ~750 slots (~5 minutes) are sold to recycle
  the 5 position slots; dead coins with no trades for 1,500 slots are dropped.
  Sell orders use maximum slippage tolerance: a rejected exit is worse than
  any fill price on a bonding curve.
- **Risk and window management.** At most 5 open positions (harness cap), the
  last 0.5 SOL of cash is never spent, stakes scale to ×0.6 if equity falls 5%
  below starting capital, and new entries stop entirely at −10% equity, after
  5.55 hours, with everything sold by 5.85 hours rather than left to the
  harness flatten. A coin is never re-entered after a filled buy.
- **Guardrail pacing.** The main sleeve normally clears the 20-coin round-trip
  requirement on its own. Only if the pace is genuinely behind after 2.5 hours
  are entry filters loosened a notch (age ≤900 slots, reserve ≤8 SOL, ≥5
  buyers, ≥65% buy share), and only after 4 hours with the quota still unmet
  does a small-stake (0.03 SOL), fast-exit quota sleeve switch on.

Parameters were sanity-checked with an independent simulator (2-slot latency,
125 bps curve fees, 2% failed transactions, per-reply size cap) against the
kit's published dev window split into four 6-hour quarters: round trips landed
at 21–26 per quarter with maximum drawdown around 2–6%. That is a tuning check
on one historical window, not a forecast — most individual trades lose a
bounded amount, and the result depends on a minority of coins running.

The bot is fully deterministic: no clock, environment, or `Math.random` reads.
Elapsed time comes from event timestamps/slots inside the replay itself.

## Layout

- `main.ts` — entry point; wires the strategy to the vendored shim.
- `strategy.ts` — all trading logic, with the parameters documented inline.
- `vendor/makefun-bot.ts` — the house `agent-fun/replay/v2` shim (copied from
  the competition kit), which owns the stdin/stdout wire protocol.
- `.makefun/owner.json` — payout wallet declaration.

## Usage

Requires Node 22.18 or later (TypeScript type-stripping, no build step, no
dependencies):

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol: it reads `hello`, `batch`,
and `done` JSON lines on stdin and writes exactly one `reply` line per batch on
stdout. Diagnostics, if any, go to stderr.

## License

MIT — see [LICENSE](LICENSE).
