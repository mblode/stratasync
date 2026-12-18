// A reference server and N real clients for convergence simulations.
//
// The server keeps rows, an ordered log and the transactions it has
// received, and follows the transport contract (types.ts TransportAdapter):
// `subscribe` replays every action after the cursor before live ones, a
// repeated clientTxId is treated as already applied, and bootstrap returns a
// consistent snapshot. Live packets in flight are lost when their socket
// closes, as with a real WebSocket.
import * as fc from "fast-check";

import type {
  DeltaPacket,
  ModelRow,
  SchemaDefinition,
  SubscribeOptions,
  TransactionBatch,
} from "../../../core/src/index";
import { FakeRuntime, settle } from "../../src/conformance/fake-runtime";
import { MemoryStorage } from "../../src/conformance/fake-storage";
import { ScriptedTransport } from "../../src/conformance/fake-transport";
import { createSyncClient } from "../../src/index";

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

export type Field = "title" | "sortOrder";

/** `c` is the client an op targets; it defaults to client 0. */
export type Op = { c?: number } & (
  | { k: "local"; id: string; field: Field; v: number }
  | { k: "foreign"; id: string; field: Field; v: number }
  | { k: "ack" }
  | { k: "reject" }
  | { k: "deliver" }
  | { k: "close" }
  | { k: "open" }
  | { k: "netErr" }
  | { k: "restart" }
  | { k: "tick"; ms: number }
);

const INITIAL_ROWS = [
  { id: "t1", sortOrder: 1, title: "a", workspaceId: "w1" },
  { id: "t2", sortOrder: 2, title: "b", workspaceId: "w1" },
];

type SyncClient = ReturnType<typeof createSyncClient>;
type SentTransaction = TransactionBatch["transactions"][number];

interface Peer {
  id: string;
  client: SyncClient;
  storage: MemoryStorage;
  transport: ScriptedTransport;
  /** Transactions the server received from this peer and has not answered. */
  received: { tx: SentTransaction; transport: ScriptedTransport }[];
  /** Live packets on this peer's open stream, not yet delivered. */
  inFlight: DeltaPacket[];
}

export const opArbitrary = (
  clients: number,
  { restarts = false } = {}
): fc.Arbitrary<Op> => {
  const c = fc.integer({ max: clients - 1, min: 0 });
  const id = fc.constantFrom("t1", "t2");
  const field = fc.constantFrom<Field>("title", "sortOrder");
  const v = fc.integer({ max: 9, min: 0 });
  const simple = (k: Op["k"]) =>
    fc.record({ c, k: fc.constant(k) }) as fc.Arbitrary<Op>;
  return fc.oneof(
    fc.record({ c, field, id, k: fc.constant("local" as const), v }),
    fc.record({ field, id, k: fc.constant("foreign" as const), v }),
    simple("ack"),
    simple("reject"),
    simple("deliver"),
    simple("close"),
    simple("open"),
    simple("netErr"),
    ...(restarts ? [simple("restart")] : []),
    fc.record({
      k: fc.constant("tick" as const),
      ms: fc.integer({ max: 3000, min: 0 }),
    })
  );
};

// ScriptedTransport keeps parked mutate calls private; the harness reads them
// to see what reached the server and to drop responses when a client dies.
const parked = (transport: ScriptedTransport) =>
  transport as unknown as {
    parkedBatches: { reject: (error: Error) => void }[];
  };

const valueOf = (f: Field, v: number) => (f === "title" ? `v${v}` : v);

const visible = (rows: Record<string, unknown>[]) =>
  rows
    .map((row) => ({ id: row.id, sortOrder: row.sortOrder, title: row.title }))
    .toSorted((a, b) => String(a.id).localeCompare(String(b.id)));

const deliver = (peer: Peer) => {
  const packet = peer.inFlight.shift();
  if (packet) {
    peer.transport.deliverDelta(packet);
  }
};
export const simulate = async (ops: Op[], clients = 1) => {
  const runtime = new FakeRuntime({ clock: 1_700_000_000_000 });
  let syncId = 100;
  const rows: Record<string, Record<string, unknown>> = Object.fromEntries(
    INITIAL_ROWS.map((row) => [row.id, { ...row }])
  );
  const log: DeltaPacket[] = [];
  /** clientTxId -> the sync id the server committed it at. */
  const applied = new Map<string, string>();
  const peers: Peer[] = [];

  const after = (cursor: string) =>
    log.filter((packet) => BigInt(packet.lastSyncId) > BigInt(cursor));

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
    log.push(packet);
    for (const peer of peers) {
      peer.inFlight.push(packet);
    }
    return String(syncId);
  };

  /** Transports of crashed clients: they have no network. */
  const dead = new WeakSet<ScriptedTransport>();

  const connect = (peer: Peer): ScriptedTransport => {
    const transport = new ScriptedTransport();
    const { parkedBatches } = parked(transport);
    const mutate = transport.mutate.bind(transport);
    transport.mutate = (batch: TransactionBatch) => {
      if (dead.has(transport)) {
        return Promise.reject(new Error("connection lost"));
      }
      const before = parkedBatches.length;
      const result = mutate(batch);
      // Only a batch the transport parked reached the server; one failed by
      // an armed network error did not.
      if (parkedBatches.length > before) {
        for (const tx of batch.transactions) {
          peer.received.push({ transport, tx });
        }
      }
      return result;
    };
    const subscribe = transport.subscribe.bind(transport);
    transport.subscribe = (options: SubscribeOptions) => {
      const subscription = subscribe(options);
      // Replay everything after the cursor, then live packets.
      peer.inFlight = after(options.afterSyncId);
      return subscription;
    };
    const closeSocket = transport.closeSocket.bind(transport);
    transport.closeSocket = () => {
      peer.inFlight = [];
      closeSocket();
    };
    transport.fetchDeltas = (cursor: string) => {
      transport.counts.deltaFetchCount += 1;
      return Promise.resolve({
        actions: after(cursor).flatMap((packet) => packet.actions),
        lastSyncId: String(syncId),
      } as DeltaPacket);
    };
    transport.bootstrap = async function* bootstrap() {
      transport.counts.bootstrapCount += 1;
      await Promise.resolve();
      for (const row of Object.values(rows)) {
        yield { data: { ...row }, modelName: "Task" } as ModelRow;
      }
      return {
        lastSyncId: String(syncId),
        subscribedSyncGroups: ["w1"],
      } as never;
    };
    return transport;
  };

  const startClient = async (peer: Peer) => {
    peer.transport = connect(peer);
    peer.client = createSyncClient({
      clientId: peer.id,
      groups: ["w1"],
      runtime,
      schema,
      storage: peer.storage,
      transport: peer.transport,
    } as never);
    await peer.client.start();
    peer.transport.openSocket();
    await settle();
  };

  // Commits a transaction the server received, once: a resend of one it
  // already applied returns the earlier sync id without a new commit.
  const apply = (peer: Peer, tx: SentTransaction): string => {
    const committed =
      applied.get(tx.clientTxId) ??
      commit(
        tx.modelId,
        { ...(tx.payload as Record<string, unknown>) },
        peer.id,
        tx.clientTxId
      );
    applied.set(tx.clientTxId, committed);
    return committed;
  };

  // Answers the oldest transaction the server received from `peer`. A
  // transaction it already applied (a resend) succeeds.
  const answer = (peer: Peer, accept: boolean) => {
    const next = peer.received.shift();
    if (!next) {
      return;
    }
    const { transport, tx } = next;
    if (applied.has(tx.clientTxId) || accept) {
      transport.settleMutation(tx.clientTxId, {
        clientTxId: tx.clientTxId,
        success: true,
        syncId: apply(peer, tx),
      });
      return;
    }
    transport.settleMutation(tx.clientTxId, {
      clientTxId: tx.clientTxId,
      error: "rejected",
      success: false,
    });
  };

  for (let index = 0; index < clients; index += 1) {
    const peer = {
      id: `client-${index}`,
      inFlight: [],
      received: [],
      storage: new MemoryStorage(),
    } as unknown as Peer;
    peers.push(peer);
    await startClient(peer);
  }

  const run = async (step: Op) => {
    const peer = peers[step.c ?? 0];
    switch (step.k) {
      case "local": {
        await peer.client.update("Task", step.id, {
          [step.field]: valueOf(step.field, step.v),
        });
        break;
      }
      case "foreign": {
        commit(step.id, { [step.field]: valueOf(step.field, step.v) }, "other");
        break;
      }
      case "ack": {
        answer(peer, true);
        break;
      }
      case "reject": {
        answer(peer, false);
        break;
      }
      case "deliver": {
        deliver(peer);
        break;
      }
      case "close": {
        peer.transport.closeSocket();
        break;
      }
      case "open": {
        peer.transport.openSocket();
        break;
      }
      case "netErr": {
        peer.transport.armError("network", "mutate");
        break;
      }
      case "restart": {
        // The process dies: the server applies the requests it received,
        // their responses are lost, and the client starts again on the same
        // storage. The dead process has no network: stop() drains queued
        // sends, and one that reached this transport would never settle.
        dead.add(peer.transport);
        for (const { tx } of peer.received) {
          apply(peer, tx);
        }
        peer.received = [];
        for (const batch of parked(peer.transport).parkedBatches.splice(0)) {
          batch.reject(new Error("connection lost"));
        }
        await peer.client.stop();
        peer.inFlight = [];
        await startClient(peer);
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
  };

  for (const step of ops) {
    await run(step);
    await settle();
  }

  // Heal the network and settle: the server accepts everything it receives
  // and every live packet is delivered.
  for (const peer of peers) {
    peer.transport.openSocket();
  }
  for (let round = 0; round < 30; round += 1) {
    await runtime.advance(5000);
    for (const peer of peers) {
      while (peer.received.length > 0) {
        answer(peer, true);
      }
    }
    await settle();
    for (const peer of peers) {
      while (peer.inFlight.length > 0) {
        deliver(peer);
      }
    }
    await settle();
  }

  const locals: ReturnType<typeof visible>[] = [];
  for (const peer of peers) {
    locals.push(
      visible(await peer.client.getAll<Record<string, unknown>>("Task"))
    );
    await peer.client.stop();
  }
  return { locals, server: visible(Object.values(rows)) };
};
