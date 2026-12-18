// Convergence simulation: real clients against a small reference server
// (tests/support/simulation.ts).
//
// fast-check generates random sequences of local edits, foreign edits, acks,
// rejections, socket drops, transport failures and clock ticks. After the
// sequence the network heals and everything settles; every client's rows
// must then equal the server's. Failures shrink to the shortest sequence that
// still breaks. Longer runs: STRATASYNC_SIM_RUNS=20000 pnpm exec vitest run
// tests/convergence-simulation.test.ts
import * as fc from "fast-check";

import { opArbitrary, simulate } from "./support/simulation";
import type { Op } from "./support/simulation";

const RUNS = Number(process.env.STRATASYNC_SIM_RUNS ?? 200);

const expectConverges = async (ops: Op[], clients = 1) => {
  const { locals, server } = await simulate(ops, clients);
  for (const local of locals) {
    expect(local).toEqual(server);
  }
  return server;
};

describe("convergence simulation", () => {
  it("one client ends equal to the server after any sequence", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArbitrary(1), { maxLength: 25 }),
        async (ops) => {
          await expectConverges(ops);
        }
      ),
      { numRuns: RUNS, timeout: 10_000 }
    );
  }, 600_000);

  it("two clients, with restarts, end equal to the server", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArbitrary(2, { restarts: true }), { maxLength: 30 }),
        async (ops) => {
          await expectConverges(ops, 2);
        }
      ),
      // A run that never settles is a hang, not a slow test: fail it here so
      // fast-check reports and shrinks it.
      { numRuns: RUNS, timeout: 10_000 }
    );
  }, 600_000);

  // Proves the check is not vacuous: edits reach the server and back.
  it("sees the server change", async () => {
    const server = await expectConverges([
      { field: "title", id: "t1", k: "local", v: 3 },
      { field: "sortOrder", id: "t2", k: "foreign", v: 7 },
    ]);
    expect(server).toEqual([
      { id: "t1", sortOrder: 1, title: "v3" },
      { id: "t2", sortOrder: 7, title: "b" },
    ]);
  });

  // Regression: a write whose HTTP send failed while the socket stayed up
  // waited for the next write, reconnect or restart. It now retries itself.
  it("delivers a write whose send failed, with no later activity", async () => {
    const server = await expectConverges([
      { field: "title", id: "t1", k: "local", v: 0 },
      { k: "netErr" },
    ]);
    expect(server[0].title).toBe("v0");
  });

  // Regression: rejecting tx_1 of a batch [tx_1, tx_2] on one field rolled
  // the field back over tx_2's value, and the echo of tx_2 was then ignored.
  it("keeps a later write when an earlier one on the same field is rejected", async () => {
    const server = await expectConverges([
      { field: "title", id: "t2", k: "local", v: 0 },
      { field: "title", id: "t2", k: "local", v: 1 },
      { k: "tick", ms: 50 },
      { k: "reject" },
    ]);
    expect(server[1].title).toBe("v1");
  });

  // Regression: a failed outbox replay during reconnect threw before the
  // delta stream reopened, so the client missed every later server change.
  it("reopens the delta stream when the reconnect replay fails", async () => {
    const server = await expectConverges([
      { k: "close" },
      { k: "netErr" },
      { field: "title", id: "t1", k: "local", v: 0 },
      { k: "open" },
      { field: "sortOrder", id: "t1", k: "foreign", v: 0 },
    ]);
    expect(server[0].sortOrder).toBe(0);
  });
});
