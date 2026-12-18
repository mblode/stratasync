// A newer server sends an action letter this client predates. The client must
// apply none of that packet, keep its cursor, say why, and re-bootstrap: a
// bootstrap returns rows, not actions, so an old client still converges. A
// server that keeps sending such actions must not drive it into a tight
// re-bootstrap loop.
import type {
  DeltaPacket,
  ModelRow,
  SchemaDefinition,
  SubscribeOptions,
  SyncAction,
} from "../../core/src/index";
import {
  isSupportedSyncActionType,
  UnsupportedSyncActionError,
} from "../../core/src/index";
import { FakeRuntime, settle } from "../src/conformance/fake-runtime";
import { MemoryStorage } from "../src/conformance/fake-storage";
import { ScriptedTransport } from "../src/conformance/fake-transport";
import { PacketStream } from "../src/conformance/packet-stream";
import { createSyncClient } from "../src/index";
import type { SyncClientEvent } from "../src/types";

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

/**
 * `raw`: the transport hands packets over as the server sent them, as a
 * custom transport may. `wire`: it decodes them the way `WebSocketManager`
 * and `fetchDeltas` do, failing the stream on an action it cannot decode.
 */
type Mode = "raw" | "wire";

const unsupportedIn = (packet: DeltaPacket): SyncAction | undefined =>
  packet.actions.find((action) => !isSupportedSyncActionType(action.action));

const decode = (mode: Mode, packet: DeltaPacket): DeltaPacket => {
  const unsupported = mode === "wire" ? unsupportedIn(packet) : undefined;
  if (unsupported) {
    throw new UnsupportedSyncActionError({
      action: unsupported.action,
      modelId: unsupported.modelId,
      modelName: unsupported.modelName,
      syncId: unsupported.id,
    });
  }
  return packet;
};

const createServer = (mode: Mode) => {
  let syncId = 10;
  const rows: Record<string, Record<string, unknown>> = {
    t1: { id: "t1", sortOrder: 1, title: "a", workspaceId: "w1" },
  };
  const log: DeltaPacket[] = [];
  let live: PacketStream | null = null;
  let bootstrapGate: Promise<null> | null = null;
  const transport = new ScriptedTransport();

  const after = (cursor: string) =>
    log.filter((packet) => BigInt(packet.lastSyncId) > BigInt(cursor));

  transport.subscribe = (options: SubscribeOptions) => {
    transport.counts.socketConnectCount += 1;
    const stream = new PacketStream();
    for (const packet of after(options.afterSyncId)) {
      stream.push(packet);
    }
    live = stream;
    const iterator: AsyncIterator<DeltaPacket> = {
      next: async () => {
        const result = await stream.next();
        return result.done
          ? result
          : { done: false, value: decode(mode, result.value) };
      },
      return: () => {
        stream.end();
        if (live === stream) {
          live = null;
        }
        return Promise.resolve({
          done: true,
          value: undefined as unknown as DeltaPacket,
        });
      },
    };
    return {
      [Symbol.asyncIterator]: () => iterator,
      unsubscribe: () => {
        stream.end();
      },
    };
  };
  const closeSocket = transport.closeSocket.bind(transport);
  transport.closeSocket = () => {
    live?.end();
    live = null;
    closeSocket();
  };
  transport.fetchDeltas = (cursor: string) => {
    transport.counts.deltaFetchCount += 1;
    try {
      return Promise.resolve(
        decode(mode, {
          actions: after(cursor).flatMap((packet) => packet.actions),
          lastSyncId: String(syncId),
        })
      );
    } catch (error) {
      return Promise.reject(error);
    }
  };
  transport.bootstrap = async function* bootstrap() {
    transport.counts.bootstrapCount += 1;
    await (bootstrapGate ?? Promise.resolve(null));
    for (const row of Object.values(rows)) {
      yield { data: { ...row }, modelName: "Task" } as ModelRow;
    }
    return { lastSyncId: String(syncId), subscribedSyncGroups: ["w1"] };
  } as ScriptedTransport["bootstrap"];

  /** Commits one packet. `newer` actions use a letter this client predates. */
  const commit = (
    changes: { data: Record<string, unknown>; newer?: boolean }[]
  ): string => {
    const actions = changes.map(({ data, newer }) => {
      syncId += 1;
      Object.assign(rows.t1 as Record<string, unknown>, data);
      return {
        action: newer ? "Z" : "U",
        clientId: "other-client",
        data: { id: "t1", ...data },
        groupId: "w1",
        id: String(syncId),
        modelId: "t1",
        modelName: "Task",
      } as unknown as SyncAction;
    });
    const packet = { actions, lastSyncId: String(syncId) };
    log.push(packet);
    live?.push(packet);
    return String(syncId);
  };

  return {
    commit,
    holdBootstrap() {
      const held = Promise.withResolvers<null>();
      bootstrapGate = held.promise;
      return () => {
        bootstrapGate = null;
        held.resolve(null);
      };
    },
    row: () => ({ ...rows.t1 }),
    transport,
  };
};

const setup = async (mode: Mode) => {
  const runtime = new FakeRuntime({ clock: 1_700_000_000_000 });
  const server = createServer(mode);
  const storage = new MemoryStorage();
  const client = createSyncClient({
    clientId: "client-1",
    groups: ["w1"],
    runtime,
    schema,
    storage,
    transport: server.transport,
  } as never);
  const events: SyncClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  await client.start();
  server.transport.openSocket();
  await settle();
  const row = () => client.getCached<Record<string, unknown>>("Task", "t1");
  const bootstraps = () => server.transport.counts.bootstrapCount;
  const unsupportedErrors = () =>
    events.filter(
      (event) =>
        event.type === "syncError" &&
        (event.error as { code?: string }).code === "UNSUPPORTED_SYNC_ACTION"
    );
  return {
    bootstraps,
    client,
    events,
    row,
    runtime,
    server,
    storage,
    unsupportedErrors,
  };
};

describe.each<Mode>(["raw", "wire"])(
  "a delta with an action this client predates (%s transport)",
  (mode) => {
    it("applies none of the packet, keeps the cursor, reports it and re-bootstraps", async () => {
      const { bootstraps, client, row, server, storage, unsupportedErrors } =
        await setup(mode);
      try {
        expect(bootstraps()).toBe(1);
        expect(client.lastSyncId).toBe("10");

        const releaseBootstrap = server.holdBootstrap();
        // One packet: a change this client can apply, then one it cannot.
        server.commit([
          { data: { title: "b" } },
          { data: { sortOrder: 9 }, newer: true },
        ]);
        await settle();

        // Nothing from the packet landed, and the cursor did not pass it.
        expect(bootstraps()).toBe(2);
        expect(row()).toMatchObject({ sortOrder: 1, title: "a" });
        expect(await storage.get("Task", "t1")).toMatchObject({
          sortOrder: 1,
          title: "a",
        });
        expect(client.lastSyncId).toBe("10");
        const meta = await storage.getMeta();
        expect(meta.lastSyncId).toBe("10");
        expect(unsupportedErrors()).toHaveLength(1);
        expect(unsupportedErrors()[0]).toMatchObject({
          error: { action: "Z", modelName: "Task", syncId: "12" },
        });

        // The bootstrap carries the newer action's effect as a row.
        releaseBootstrap();
        await settle();
        expect(row()).toMatchObject(server.row());
        expect(client.lastSyncId).toBe("12");
        expect(client.state).toBe("syncing");

        // The stream is open again from the new cursor.
        server.commit([{ data: { title: "c" } }]);
        await settle();
        expect(row()).toMatchObject({ sortOrder: 9, title: "c" });
        expect(client.lastSyncId).toBe("13");
      } finally {
        await client.stop();
      }
    });

    it("backs off when the delta right after the re-bootstrap fails the same way", async () => {
      const { bootstraps, client, row, runtime, server, unsupportedErrors } =
        await setup(mode);
      try {
        server.commit([{ data: { sortOrder: 2 }, newer: true }]);
        await settle();
        expect(bootstraps()).toBe(2);
        expect(client.lastSyncId).toBe("11");

        // The next delta fails too: no immediate re-bootstrap.
        server.commit([{ data: { sortOrder: 3 }, newer: true }]);
        await settle();
        expect(unsupportedErrors()).toHaveLength(2);
        expect(bootstraps()).toBe(2);
        expect(client.lastSyncId).toBe("11");
        await runtime.advance(4999);
        expect(bootstraps()).toBe(2);
        await runtime.advance(1);
        expect(bootstraps()).toBe(3);
        expect(row()).toMatchObject({ sortOrder: 3 });
        expect(client.lastSyncId).toBe("12");

        // Again: the wait doubles.
        server.commit([{ data: { sortOrder: 4 }, newer: true }]);
        await settle();
        await runtime.advance(5000);
        expect(bootstraps()).toBe(3);
        await runtime.advance(5000);
        expect(bootstraps()).toBe(4);
        expect(row()).toMatchObject({ sortOrder: 4 });

        // A packet that applies does not end the streak: the next failure
        // still waits, now 20s.
        server.commit([{ data: { title: "ok" } }]);
        await settle();
        expect(row()).toMatchObject({ title: "ok" });
        server.commit([{ data: { sortOrder: 5 }, newer: true }]);
        await settle();
        expect(bootstraps()).toBe(4);
        await runtime.advance(19_999);
        expect(bootstraps()).toBe(4);
        await runtime.advance(1);
        expect(bootstraps()).toBe(5);
        expect(row()).toMatchObject({ sortOrder: 5, title: "ok" });

        // Only a quiet spell with no unsupported action ends it: the next
        // failure after ten quiet minutes re-bootstraps at once again.
        await runtime.advance(10 * 60_000);
        server.commit([{ data: { sortOrder: 6 }, newer: true }]);
        await settle();
        expect(bootstraps()).toBe(6);
        expect(row()).toMatchObject({ sortOrder: 6 });
      } finally {
        await client.stop();
      }
    });

    it("does not re-bootstrap once per unknown action mixed into ordinary writes", async () => {
      const { bootstraps, client, row, server, unsupportedErrors } =
        await setup(mode);
      try {
        expect(bootstraps()).toBe(1);
        const rounds = 5;
        for (let round = 0; round < rounds; round += 1) {
          // An ordinary packet, then one with an action this client predates,
          // with no time passing in between.
          server.commit([{ data: { title: `w${round}` } }]);
          await settle();
          server.commit([{ data: { sortOrder: 100 + round }, newer: true }]);
          await settle();
        }
        // Only the first unknown action re-bootstrapped at once; the rest
        // wait out the backoff instead of a snapshot per action.
        expect(bootstraps()).toBe(2);
        expect(unsupportedErrors().length).toBeGreaterThanOrEqual(2);
        expect(row()).toMatchObject({ sortOrder: 100 });
      } finally {
        await client.stop();
      }
    });
  }
);

describe("a newer action met during catch-up", () => {
  it("re-bootstraps instead of applying the page or advancing the cursor", async () => {
    const { bootstraps, client, row, server, unsupportedErrors } =
      await setup("wire");
    try {
      // Missed while the socket was down; the reconnect catches up over HTTP.
      server.transport.closeSocket();
      await settle();
      server.commit([
        { data: { title: "b" } },
        { data: { sortOrder: 9 }, newer: true },
      ]);
      server.transport.openSocket();
      await settle();

      expect(unsupportedErrors().length).toBeGreaterThanOrEqual(1);
      expect(bootstraps()).toBe(2);
      expect(row()).toMatchObject({ sortOrder: 9, title: "b" });
      expect(client.lastSyncId).toBe("12");
    } finally {
      await client.stop();
    }
  });
});
