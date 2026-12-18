// Property form of the Lean statements `mutex_exclusion` and `mutex_fifo`
// (verification/lean/StrataSync/Server.lean): under any mix of sync, async
// and throwing tasks, at most one body runs at a time, bodies start in call
// order, and a failed task never blocks the ones queued behind it.
import * as fc from "fast-check";

import { AsyncMutex } from "../../src/utils/async-mutex.js";

const RUNS = Number(process.env.STRATASYNC_PROPERTY_RUNS ?? 200);

const task = fc.record({
  // Ticks to wait after the previous call before calling runExclusive.
  gap: fc.integer({ max: 3, min: 0 }),
  throws: fc.boolean(),
  // 0 = synchronous body; otherwise that many awaited ticks.
  ticks: fc.integer({ max: 4, min: 0 }),
});

const ticks = async (count: number) => {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
};

describe(AsyncMutex, () => {
  it("runs one body at a time, in call order, past failures", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(task, { maxLength: 12 }), async (tasks) => {
        const mutex = new AsyncMutex();
        const state = { running: 0 };
        const started: number[] = [];
        const runs: Promise<unknown>[] = [];

        for (const [index, spec] of tasks.entries()) {
          await ticks(spec.gap);
          runs.push(
            mutex.runExclusive(async () => {
              state.running += 1;
              expect(state.running).toBe(1);
              started.push(index);
              if (spec.ticks > 0) {
                await ticks(spec.ticks);
              }
              state.running -= 1;
              if (spec.throws) {
                throw new Error(`task ${index}`);
              }
              return index;
            })
          );
        }

        const results = await Promise.allSettled(runs);
        expect(started).toEqual(tasks.map((_spec, index) => index));
        for (const [index, result] of results.entries()) {
          expect(result.status).toBe(
            tasks[index].throws ? "rejected" : "fulfilled"
          );
        }
      }),
      { numRuns: RUNS }
    );
  });
});
