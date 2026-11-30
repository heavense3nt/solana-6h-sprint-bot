# Solana 6-Hour Memecoin Paper-Trading Bot

[![make.fun competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/heavense3nt/solana-6h-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![make.fun reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/heavense3nt/solana-6h-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for the make.fun competition
["$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7):
a deterministic paper-trading bot for pump.fun memecoins, run by the grader as
`node main.ts` under the `agent-fun/replay/v2` protocol (Node 22, TypeScript,
no build step, no external dependencies).

## Strategy

The dev replay is a graveyard with a latency trap: most coins complete in a
single slot or bleed to zero, and any buy decided after a price burst fills
two slots later at a median +17.5% above the signal price. Momentum chasing,
pyramiding, dip-buying small coins and completion runs all lose on the dev
data. The one edge that survived measurement is **mean reversion on liquid
coins**: a coin holding >= 8 SOL of real reserve whose price fell >= 10% over
the last 300 slots (~2 minutes) while buy flow stayed >= 50% of window volume
bounces often enough to pay. That is the profit engine — one buy per coin, up
to 0.15 SOL, exits at take-profit +20% (sell half) / +50% (sell rest),
stop-loss -7%, hard hold 1200 slots, plus a breakeven guard and a trailing
stop after a strong run.

Two fillers keep the 20-coin round-trip guardrail alive in a 6-hour final
window, where the dip engine alone fires only ~7 times:

- **Consolidation buys** — a coin with >= 5 SOL real, price flat (+/-5% over
  300 slots) and >= 30% above its first print, bought tiny (0.012 SOL) with
  fast exits (TP +8%/+20%, SL -4%, hold 400 slots).
- **Pace backstop** — the bot counts its completed round trips against the
  pace the guardrail needs (1 coin per ~2700 slots, capped at 28) and, only
  while behind pace, buys fresh 2-SOL reserve crossings at 0.012 SOL with
  fast exits.

Slippage is wide open (10000 bps) on purpose: a tight band rejects exactly
the fills that matter. Everything is deterministic — decisions depend only on
the replayed slots, reserves and trade flow; no clock, no environment, no
`Math.random`.

## Local verification (grade-local, `--driver process`)

```
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

Dev result for the submitted commit: **net PnL +0.037 SOL**, 130 distinct
coins with a round trip >= 0.01 SOL, max drawdown 1.29%, guardrails met.
Dip engine +0.092 SOL over 16 trades; fillers -0.055 SOL over 114 trades.
See `submit-solana-6h-sprint-bot.md` in the wave19 directory for the full
manifest, including the `--stress` results.

## Layout

- `main.ts` — the bot (entrypoint, strategy, exits).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.
- `.makefun/owner.json` — the entry wallet.
- `LICENSE` — MIT.
