![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg) ![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/savanastigmata-sys/pump-replay-dec13/rank.svg) ![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/savanastigmata-sys/pump-replay-dec13/reward.svg)

# Pump Replay Dip-Rebound Bot

Deterministic paper-trading bot for the make.fun
[Pump.fun 6h Free Paper Replay](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
competition (`pumpfun-replay/v2`, ranked by net PnL, paper money only).

## Strategy

The bot answers every hello/batch/orders slot cycle of the replay protocol:

- It tracks each mint's curve price, peak, unique buyers, buy/sell flow and
  recent price history from the batch events.
- It only buys coins that already proved demand (real reserve and buyer
  thresholds), retraced hard from their peak, and are rebounding off the
  recent low with buy flow still dominant.
- Position size is capped by the harness order cap (1% of real reserve),
  a fixed SOL budget, and free cash; at most 5 positions are open at once.
- Exits are fast because pumps spike and dump within a few hundred slots:
  take profit, stop loss, trailing stop, inactivity and a hard max-hold.

Everything is deterministic: no network, no randomness, no secrets.

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK in
`vendor/makefun-bot.ts`. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg) ![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/savanastigmata-sys/pump-replay-dec13/rank.svg) ![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/savanastigmata-sys/pump-replay-dec13/reward.svg)
