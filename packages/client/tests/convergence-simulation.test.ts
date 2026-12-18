// Convergence simulation: one real client against a small reference server.
//
// fast-check generates random sequences of local edits, foreign edits, acks,
// rejections, socket drops, transport failures and clock ticks. After the
// sequence the network heals and everything settles; the client's rows must
// then equal the server's. Failures shrink to the shortest sequence that
// still breaks. Longer runs: STRATASYNC_SIM_RUNS=20000 pnpm exec vitest run
// tests/convergence-simulation.test.ts
import * as fc from "fast-check";

import type {
  DeltaPacket,
  SchemaDefinition,
  TransactionBatch,
} from "../../core/src/index";
import { FakeRuntime, settle } from "../src/conformance/fake-runtime";
import { MemoryStorage } from "../src/conformance/fake-storage";
import { ScriptedTransport } from "../src/conformance/fake-transport";
import { createSyncClient } from "../src/index";

const RUNS = Number(process.env.STRATASYNC_SIM_RUNS ?? 200);

const schema = {
  models: {
    Task: {
      fields: {
        id: { indexed: true, nullable: false, type: "id" },
        sortOrder: { indexed: false, nullable: false, type: "number" },
        title: { indexed: false, nullable: false, type: "string" },
        workspaceId: { indexed: true, nullable: false, type: "id" },
      },
      groupKey: "workspaceId",
      loadStrategy: "instant",
      name: "Task",
      primaryKey: "id",
    },
  },
} as SchemaDefinition;

type Field = "title" | "sortOrder";
type Op =
  | { k: "local"; id: string; field: Field; v: number }
  | { k: "foreign"; id: string; field: Field; v: number }
  | { k: "ack" }
  | { k: "reject" }
  | { k: "deliver" }
  | { k: "close" }
  | { k: "open" }
  | { k: "netErr" }
  | { k: "tick"; ms: number };

const INITIAL_ROWS = [
  { id: "t1", sortOrder: 1, title: "a", workspaceId: "w1" },
  { id: "t2", sortOrder: 2, title: "b", workspaceId: "w1" },
];

const id = fc.constantFrom("t1", "t2");
const field = fc.constantFrom<Field>("title", "sortOrder");
const digit = fc.integer({ max: 9, min: 0 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ field, id, k: fc.constant("local" as const), v: digit }),
  fc.record({ field, id, k: fc.constant("foreign" as const), v: digit }),
  fc.constant({ k: "ack" as const }),
  fc.constant({ k: "reject" as const }),
  fc.constant({ k: "deliver" as const }),
  fc.constant({ k: "close" as const }),
  fc.constant({ k: "open" as const }),
  fc.constant({ k: "netErr" as const }),
  fc.record({
    k: fc.constant("tick" as const),
    ms: fc.integer({ max: 3000, min: 0 }),
  })
);

const valueOf = (f: Field, v: number) => (f === "title" ? `v${v}` : v);

const visible = (rows: Record<string, unknown>[]) =>
  rows
    .map((row) => ({ id: row.id, sortOrder: row.sortOrder, title: row.title }))
    .toSorted((a, b) => String(a.id).localeCompare(String(b.id)));

const simulate = async (ops: Op[]) => {
  const runtime = new FakeRuntime({ clock: 1_700_000_000_000 });
  const storage = new MemoryStorage();
  const transport = new ScriptedTransport();

  // The reference server: rows, an ordered log, and what has reached it.
  let syncId = 100;
  const rows: Record<string, Record<string, unknown>> = Object.fromEntries(
    INITIAL_ROWS.map((row) => [row.id, { ...row }])
  );
  const received: TransactionBatch["transactions"] = [];
  const undelivered: DeltaPacket[] = [];
  const serverLog: DeltaPacket[] = [];

  // Count a batch as received only if the transport parked it; a batch failed
  // by an armed network error never reached the server.
  const { parkedBatches } = transport as unknown as {
    parkedBatches: unknown[];
  };
  const mutate = transport.mutate.bind(transport);
  transport.mutate = (batch: TransactionBatch) => {
    const before = parkedBatches.length;
    const result = mutate(batch);
    if (parkedBatches.length > before) {
      received.push(...batch.transactions);
    }
    return result;
  };
  transport.fetchDeltas = (after: string) => {
    transport.counts.deltaFetchCount += 1;
    const actions = serverLog
      .flatMap((packet) => packet.actions)
      .filter((action) => BigInt(action.id) > BigInt(after));
    return Promise.resolve({
      actions,
      lastSyncId: String(syncId),
    } as DeltaPacket);
  };

  const commit = (
    modelId: string,
    data: Record<string, unknown>,
    clientId: string,
    clientTxId?: string
  ): string => {
    syncId += 1;
    Object.assign(rows[modelId], data);
    const packet = {
      actions: [
        {
          action: "U",
          clientId,
          clientTxId,
          data,
          groupId: "w1",
          id: String(syncId),
          modelId,
          modelName: "Task",
        },
      ],
      lastSyncId: String(syncId),
    } as DeltaPacket;
    undelivered.push(packet);
    serverLog.push(packet);
    return String(syncId);
  };

  const answerOldest = (accept: boolean) => {
    const tx = received.shift();
    if (!tx) {
      return;
    }
    if (accept) {
      const committed = commit(
        tx.modelId,
        { ...(tx.payload as Record<string, unknown>) },
        "me",
        tx.clientTxId
      );
      transport.settleMutation(tx.clientTxId, {
        clientTxId: tx.clientTxId,
        success: true,
        syncId: committed,
      });
    } else {
      transport.settleMutation(tx.clientTxId, {
        clientTxId: tx.clientTxId,
        error: "rejected",
        success: false,
      });
    }
  };

  transport.queueBootstrap(
    INITIAL_ROWS.map((row) => ({ data: { ...row }, modelName: "Task" })),
    { lastSyncId: "100", subscribedSyncGroups: ["w1"] } as never
  );
  const client = createSyncClient({
    clientId: "me",
    groups: ["w1"],
    runtime,
    schema,
    storage,
    transport,
  } as never);
  await client.start();
  transport.openSocket();
  await settle();

  for (const step of ops) {
    switch (step.k) {
      case "local": {
        await client.update("Task", step.id, {
          [step.field]: valueOf(step.field, step.v),
        });
        break;
      }
      case "foreign": {
        commit(step.id, { [step.field]: valueOf(step.field, step.v) }, "other");
        break;
      }
      case "ack": {
        answerOldest(true);
        break;
      }
      case "reject": {
        answerOldest(false);
        break;
      }
      case "deliver": {
        const packet = undelivered.shift();
        if (packet) {
          transport.deliverDelta(packet);
        }
        break;
      }
      case "close": {
        transport.closeSocket();
        break;
      }
      case "open": {
        transport.openSocket();
        break;
      }
      case "netErr": {
        transport.armError("network", "mutate");
        break;
      }
      case "tick": {
        await runtime.advance(step.ms);
        break;
      }
      default: {
        break;
      }
    }
    await settle();
  }

  // Heal the network and let everything settle: every write the server
  // receives is accepted, every committed packet is delivered.
  transport.openSocket();
  for (let round = 0; round < 30; round += 1) {
    await runtime.advance(5000);
    while (received.length > 0) {
      answerOldest(true);
    }
    await settle();
    while (undelivered.length > 0) {
      transport.deliverDelta(undelivered.shift() as DeltaPacket);
    }
    await settle();
  }

  const local = visible(await client.getAll<Record<string, unknown>>("Task"));
  await client.stop();
  return { local, server: visible(Object.values(rows)) };
};

const expectConverges = async (ops: Op[]) => {
  const { local, server } = await simulate(ops);
  expect(local).toEqual(server);
  return server;
};

describe("convergence simulation", () => {
  it("one client ends equal to the server after any sequence", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 25 }), async (ops) => {
        await expectConverges(ops);
      }),
      { numRuns: RUNS }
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
