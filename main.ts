// Entrypoint for the Six-Hour Pump.fun Paper Trading Sprint (agent-fun/replay/v2).
// Executed directly by Node 22+ via `node /bot/main.ts` with zero external dependencies.

import { runBot } from './vendor/makefun-bot.ts';
import { createTradingBot, DEFAULT_CONFIG } from './strategy.ts';

await runBot(createTradingBot(DEFAULT_CONFIG));
