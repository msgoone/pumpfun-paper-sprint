# Pump.fun Paper Sprint — Confirmed Momentum, Fast Exit

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/msgoone/pumpfun-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/msgoone/pumpfun-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the make.fun Pump.fun Paper Sprint replay
(`agent-fun/replay/v2`): 10 SOL of paper capital, at most 5 open positions,
ranked on net PnL over a six-hour forward replay of pump.fun bonding-curve
data. Guardrails: round trips on at least 20 distinct coins, max drawdown
50% or less, and net PnL above 0 SOL after fees to take a paid place.

## Strategy in one paragraph

Most pump.fun coins die, so the bot never buys a launch. It buys only after
other buyers have proven demand: price up at least +10% over a 3-minute
lookback (but not already vertical), real SOL reserve between 4 and 40 SOL,
at least 25 trades from at least 20 distinct buyers, buy-heavy recent flow
(buy SOL at least 1.8x sell SOL, at least 16 trades in 3 minutes), the coin
still trading right now, and the creator has not sold. One entry per coin,
ever — no revenge re-entries. If entries fall behind the pace needed to
clear the 20-coin bar inside six hours (~5 entries/hour, capped at 30),
evidence requirements and stake step down through looser tiers, so the bar
is never missed for lack of strict signals.

## Risk rules

- Stake 0.4 SOL per position (less on looser pace tiers), capped by the
  harness size cap (1% of the coin's real reserve) and scaled down as
  equity bleeds (half size after -5% drawdown, quarter after -10%).
- Hard stop: sell everything at -14% mark-to-market vs cost.
- Trailing stop: arms at +25%, sells on a 10% giveback from the peak value.
- Take profit: sell everything at +40% — pump.fun momentum usually
  round-trips, so bank it instead of riding it back down.
- Time stop: out after 40 minutes unless holding above -5%; absolute max
  hold 60 minutes.
- Stale exit: no trade on the coin for 6 minutes means leave while the
  curve still has a bid.
- Creator sells while we hold: exit immediately.
- Portfolio kill switch: equity 10% below its peak stops new entries
  (once the 20-coin guardrail bar is met; before that, minimum-size
  entries continue so the bar is never missed).
- Exits are evaluated before entries in every batch, and exit orders accept
  wide slippage so a dying coin cannot trap the position.

## Determinism

Decisions depend only on the harness hello/batch/fill messages. No clock,
no environment, no randomness, no network. Two runs of the same replay
produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (authored for this bounty).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` shim, copied
  verbatim as the kit instructs; it owns the stdin/stdout wire protocol.

## Run

The grader runs `node main.ts` (Node 22.18+; TypeScript is stripped
natively, no build or install). Locally, grade it with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## License

MIT — see `LICENSE`.
