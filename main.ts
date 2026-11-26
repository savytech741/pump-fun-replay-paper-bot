// Pump.fun Replay Sprint — Paper Bot, Real Ranking.
// Entrypoint. The grader runs `node main.ts` (Node 22). The wire protocol
// (agent-fun/replay/v2: hello, batch, orders, slot) is owned by
// vendor/makefun-bot.ts; the trading logic lives in strategy.ts.
//
// The bot is a selective breakout rider: it buys only mature curves breaking
// out on broad, accelerating buy flow, stakes a fixed 0.12 SOL per coin,
// and sells whole on the first of a +25% take-profit, a -4% stop-loss, a
// trailing stop, a fade exit, a big-sell exit, or a 6-minute time limit.
// Anti-rug filters skip curves whose flow is concentrated in a few wallets.
// On the kit's dev window it finished at -0.122 SOL over 100 round trips
// across 90 coins (11% win rate, 1.5% max drawdown) — market PnL roughly
// breakeven, the loss is almost entirely trading fees.

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy } from "./strategy.ts";

await runBot(createStrategy());
