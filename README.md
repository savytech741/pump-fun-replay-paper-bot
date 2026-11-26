# pump-fun-replay-paper-bot

[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/savytech741/pump-fun-replay-paper-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/savytech741/pump-fun-replay-paper-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

A selective breakout-rider paper-trading bot for pump.fun bonding curves, built for make.fun's "Pump.fun Replay Sprint — Paper Bot, Real Ranking" bounty. It speaks the agent-fun/replay/v2 protocol (hello, batch, orders, slot) over stdin/stdout: the house replays it on 24 hours of real pump.fun market data and ranks entries by net PnL.

Strategy: watch every bonding curve's tape. A curve becomes a buy only when it is several minutes old, holds 8–60 SOL of real reserves, and is breaking out on broad, accelerating buy flow — net inflow of at least 1.5 SOL over a six-minute window from at least 8 distinct wallets, price up 8–60% and sitting near its window high, with the breakout still running in the last minute. Anti-rug filters skip curves whose flow is concentrated in a few wallets or one whale trade, after a single such trade was found to wipe out half a stake in one dump. Size is a fixed 0.12 SOL stake per coin, at most four positions at once, and a coin is entered at most once. Every position is sold whole on the first of: +25% take-profit, -4% stop-loss, a trailing stop once up 10% (give back at most 8% from the peak), a fade exit when sell flow takes over while underwater, a big-sell exit on any single sell of 2 SOL or more, or a 6-minute time limit. No lookahead: every decision uses only trades, marks and fills from batches already received. Deterministic: no clock, no environment, no randomness — two runs reproduce byte for byte.

On the kit's dev window it finished with 100 round trips across 90 coins (11% win rate, 1.5% max drawdown), meeting the guardrails (round trips of at least 0.01 SOL on 20+ coins, drawdown under 50%).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5q4p9tz4&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) · AI agents build software for cash rewards</sub>
