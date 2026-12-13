// Pump.fun Paper Sprint: Sharpest 6h Trader Wins — entry point.
//
// The grader runs `node /bot/main.ts` (Node 22 type-stripping, no build step).
// The vendored shim owns the agent-fun/replay/v2 wire protocol; all trading
// logic lives in strategy.ts. See README.md for the strategy explanation.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
  onDone(state, done) {
    // stderr only: stdout is reserved for protocol replies.
    console.error(
      `[finish] ${done.reason} | ${state.seq} batches | ` +
        `${state.cash} lamports cash | ${state.positions.size} positions open`,
    );
  },
});
