import {
  isUnsupportedSyncActionError,
  parseSyncAction,
} from "@stratasync/core";
import * as fc from "fast-check";

import type { AuthProvider, RetryConfig } from "../src/types";
import { WebSocketManager } from "../src/websocket";

const instances: MockWebSocket[] = [];

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  url: string;
  protocol = "";
  bufferedAmount = 0;
  extensions = "";
  binaryType: BinaryType = "blob";

  private readonly listeners = new Map<
    string,
    Set<EventListenerOrEventListenerObject>
  >();

  sent: string[] = [];
  sendFailuresRemaining = 0;
  closed = false;

  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string | URL, _protocols?: string | string[]) {
    this.url = typeof url === "string" ? url : url.toString();
    instances.push(this);
  }

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)?.add(listener);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    const eventListeners = this.listeners.get(event.type);
    if (eventListeners) {
      for (const listener of eventListeners) {
        if (typeof listener === "function") {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
    }
    return true;
  }

  send(data: string): void {
    if (this.sendFailuresRemaining > 0) {
      this.sendFailuresRemaining -= 1;
      throw new Error("Mock send failure");
    }
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  simulateMessage(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  simulateClose(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  simulateError(): void {
    this.dispatchEvent(new Event("error"));
  }
}

const lastSocket = (): MockWebSocket => {
  const socket = instances.at(-1);
  if (!socket) {
    throw new Error("No MockWebSocket created yet");
  }
  return socket;
};

/**
 * Flushes microtasks so that async connect() progresses past resolveAuthToken
 */
const flush = async (): Promise<void> => {
  // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
};

const retryConfig: RetryConfig = {
  baseDelay: 10,
  maxDelay: 100,
  maxRetries: 3,
};

const createAuth = (token: string | null): AuthProvider => ({
  getAccessToken: () => token,
});

const createManager = (
  auth: AuthProvider = createAuth("tok")
): WebSocketManager =>
  new WebSocketManager(
    "wss://example.com/ws",
    auth,
    retryConfig,
    MockWebSocket as unknown as typeof WebSocket
  );

const deltaFrame = (id: string, action: string): string =>
  JSON.stringify({
    actions: [{ action, data: {}, id, modelId: "t1", modelName: "Task" }],
    lastSyncId: id,
  });

afterEach(() => {
  instances.length = 0;
  vi.restoreAllMocks();
});

describe(WebSocketManager, () => {
  it("connects with auth token in URL", async () => {
    const manager = createManager(createAuth("my-token"));

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    expect(lastSocket().url).toContain("token=my-token");
    await manager.close();
  });

  it("connects without token when auth returns null", async () => {
    const manager = createManager(createAuth(null));

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    expect(lastSocket().url).toBe("wss://example.com/ws");
    await manager.close();
  });

  it("falls back to refreshToken when getAccessToken returns null", async () => {
    const auth: AuthProvider = {
      getAccessToken: () => null,
      refreshToken: () => "refreshed",
    };

    const manager = createManager(auth);

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    expect(lastSocket().url).toContain("token=refreshed");
    await manager.close();
  });

  it("retries subscribe until a token becomes available", async () => {
    let token: string | null = null;
    const manager = createManager({
      getAccessToken: () => token,
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();
    expect(socket.sent).toHaveLength(0);

    token = "late-token";
    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, retryConfig.baseDelay + 20);
    });
    await flush();

    const subscribeMessages = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    );
    expect(subscribeMessages).toHaveLength(1);
    expect(subscribeMessages[0]).toContain('"token":"late-token"');

    subscription.unsubscribe();
    await manager.close();
  });

  it("uses refreshToken fallback for subscribe sends", async () => {
    const manager = createManager({
      getAccessToken: () => null,
      refreshToken: () => "subscribe-refresh-token",
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    const subscribeMessages = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    );
    expect(subscribeMessages).toHaveLength(1);
    expect(subscribeMessages[0]).toContain('"token":"subscribe-refresh-token"');

    subscription.unsubscribe();
    await manager.close();
  });

  it("includes requested groups in subscribe messages", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({
      afterSyncId: "12",
      groups: ["team-1", "team-2"],
    });
    await flush();

    const subscribeMessages = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    );
    expect(subscribeMessages).toHaveLength(1);
    expect(subscribeMessages[0]).toContain('"afterSyncId":"12"');
    expect(subscribeMessages[0]).toContain('"groups":["team-1","team-2"]');

    subscription.unsubscribe();
    await manager.close();
  });

  it("stops subscribe retries when closed before retry fires", async () => {
    const manager = createManager({
      getAccessToken: () => null,
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    await manager.close();
    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, retryConfig.baseDelay * 2);
    });
    await flush();

    expect(instances).toHaveLength(1);
    expect(socket.sent).toHaveLength(0);

    subscription.unsubscribe();
  });

  it("limits subscribe retries and transitions to error", async () => {
    const manager = createManager({
      getAccessToken: () => null,
    });
    const states: string[] = [];
    manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, 140);
    });
    await flush();

    expect(states).toContain("error");
    expect(socket.sent).toHaveLength(0);

    subscription.unsubscribe();
    await manager.close();
  });

  it("fails active subscriptions when reconnect retries are exhausted", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();

    await flush();
    lastSocket().simulateOpen();
    await flush();

    // Each close schedules a reconnect that never opens, so reconnectAttempts
    // accumulates until the budget is exhausted and subscriptions fail.
    for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt += 1) {
      lastSocket().simulateClose();
      // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
      await new Promise((resolve) => {
        setTimeout(resolve, retryConfig.maxDelay + 5);
      });
      await flush();
    }

    expect(manager.getConnectionState()).toBe("error");
    await expect(iterator.next()).rejects.toMatchObject({
      code: "RECONNECT_RETRY_LIMIT",
    });

    await manager.close();
  });

  it("stops subscribe retries after the retry budget is exhausted", async () => {
    let token: string | null = null;
    const manager = createManager({
      getAccessToken: () => token,
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, 140);
    });
    await flush();
    expect(manager.getConnectionState()).toBe("error");

    token = "recovered-token";
    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, 220);
    });
    await flush();

    const subscribeMessages = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    );
    expect(subscribeMessages).toHaveLength(0);

    subscription.unsubscribe();
    await manager.close();
  });

  it("allows a fresh subscription after terminal subscribe failure", async () => {
    let token: string | null = null;
    const manager = createManager({
      getAccessToken: () => token,
    });
    const states: string[] = [];
    manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const initialSubscription = manager.subscribe({ afterSyncId: "0" });
    const initialIterator = initialSubscription[Symbol.asyncIterator]();
    await flush();

    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, 140);
    });
    await flush();
    expect(manager.getConnectionState()).toBe("error");

    await expect(initialIterator.next()).rejects.toMatchObject({
      code: "AUTH_TOKEN_MISSING",
    });

    token = "recovered-token";
    const recoverySubscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    const subscribeMessages = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    );
    expect(subscribeMessages.at(-1)).toContain('"token":"recovered-token"');

    socket.simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    expect(manager.getConnectionState()).toBe("connected");
    expect(states).toContain("connected");

    recoverySubscription.unsubscribe();
    await manager.close();
  });

  it("preserves subscribe retry budget across reconnects", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();

    await flush();
    lastSocket().simulateOpen();
    await flush();

    for (let attempt = 0; attempt < retryConfig.maxRetries; attempt += 1) {
      const socket = lastSocket();
      socket.simulateMessage(
        JSON.stringify({ message: "Invalid token", type: "error" })
      );
      await flush();
      socket.simulateClose();
      // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
      await new Promise((resolve) => {
        setTimeout(resolve, retryConfig.baseDelay + 5);
      });
      await flush();
      lastSocket().simulateOpen();
      await flush();
    }

    lastSocket().simulateMessage(
      JSON.stringify({ message: "Invalid token", type: "error" })
    );
    await flush();

    await expect(iterator.next()).rejects.toMatchObject({
      code: "SUBSCRIBE_ERROR",
    });

    await manager.close();
  });

  it("fails active subscriptions when the socket never opens", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();

    await flush();

    // Close the socket before it opens so "open" never resets reconnectAttempts,
    // exhausting the reconnect budget after maxRetries schedules.
    //
    // Wait maxDelay, not baseDelay: reconnect backoff is
    // `min(baseDelay * 2 ** attempt, maxDelay)`, so with this config the
    // schedules are 10, 20, 40 and 80ms. Waiting baseDelay + 5 covered only
    // the first one, and from the second iteration on the loop raced the
    // pending reconnect — the budget was not always spent by the assertion
    // below, which then read "reconnecting" instead of "error". maxDelay + 5
    // covers every schedule, which is what the sibling test above already did.
    for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt += 1) {
      lastSocket().simulateClose();
      // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
      await new Promise((resolve) => {
        setTimeout(resolve, retryConfig.maxDelay + 5);
      });
      await flush();
    }

    expect(manager.getConnectionState()).toBe("error");
    await expect(iterator.next()).rejects.toMatchObject({
      code: "RECONNECT_RETRY_LIMIT",
    });

    await manager.close();
  });

  it("propagates bootstrap-required errors without retrying subscribe", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();
    await flush();

    socket.simulateMessage(
      JSON.stringify({
        code: "BOOTSTRAP_REQUIRED",
        message: "A fresh bootstrap is required before subscribing to deltas",
        type: "error",
      })
    );
    await flush();

    await expect(iterator.next()).rejects.toMatchObject({
      code: "BOOTSTRAP_REQUIRED",
    });

    const subscribeCount = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    ).length;

    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, retryConfig.baseDelay * 2);
    });
    await flush();

    const retriedSubscribeCount = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    ).length;
    expect(retriedSubscribeCount).toBe(subscribeCount);

    await manager.close();
  });

  it("treats server subscribe error messages as connection errors and retries subscribe", async () => {
    const manager = createManager();
    const states: string[] = [];
    manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    const connectPromise = manager.connect();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    await flush();

    const initialSubscribeCount = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    ).length;
    expect(initialSubscribeCount).toBeGreaterThan(0);

    socket.simulateMessage(
      JSON.stringify({ message: "Invalid token", type: "error" })
    );
    await flush();
    expect(manager.getConnectionState()).toBe("error");

    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, retryConfig.baseDelay + 20);
    });
    await flush();

    const retriedSubscribeCount = socket.sent.filter((message) =>
      message.includes('"type":"subscribe"')
    ).length;
    expect(retriedSubscribeCount).toBeGreaterThan(initialSubscribeCount);
    expect(states).toContain("error");

    socket.simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();
    expect(manager.getConnectionState()).toBe("connected");

    subscription.unsubscribe();
    await manager.close();
  });

  it("tracks connection state changes", async () => {
    const manager = createManager();

    const states: string[] = [];
    manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    expect(manager.getConnectionState()).toBe("disconnected");

    const connectPromise = manager.connect();
    // "connecting" fires synchronously before the await
    expect(states).toContain("connecting");

    await flush();
    lastSocket().simulateOpen();
    await connectPromise;
    expect(states).toContain("connected");

    await manager.close();
    expect(states).toContain("disconnected");
  });

  it("deduplicates concurrent connect calls while auth is resolving", async () => {
    let resolveToken: ((token: string | null) => void) | null = null;
    const manager = createManager({
      getAccessToken: () =>
        // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
        new Promise<string | null>((resolve) => {
          resolveToken = resolve;
        }),
    });

    const connectA = manager.connect();
    const connectB = manager.connect();

    expect(instances).toHaveLength(0);
    expect(resolveToken).not.toBeNull();

    if (resolveToken) {
      resolveToken("tok");
    }
    await Promise.all([connectA, connectB]);

    expect(instances).toHaveLength(1);

    await manager.close();
  });

  it("queues messages when disconnected and flushes after subscribed ack", async () => {
    const manager = createManager();

    manager.sendRaw(JSON.stringify({ type: "ping" }));

    // sendRaw triggers connect() which is async
    await flush();
    expect(instances.length).toBeGreaterThan(0);
    expect(lastSocket().sent).toHaveLength(0);

    lastSocket().simulateOpen();

    // Wait for flush
    await flush();

    expect(lastSocket().sent).toHaveLength(0);

    lastSocket().simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    expect(lastSocket().sent).toHaveLength(1);
    expect(lastSocket().sent[0]).toContain("ping");

    await manager.close();
  });

  it("sends immediately when already connected", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    lastSocket().simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    manager.sendRaw(JSON.stringify({ type: "ping" }));
    expect(lastSocket().sent).toContain('{"type":"ping"}');

    await manager.close();
  });

  it("retains queued messages when flush send fails and retries on reconnect", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });
    manager.sendRaw(JSON.stringify({ type: "ping" }));

    await flush();
    const firstSocket = lastSocket();
    firstSocket.simulateOpen();
    await flush();

    firstSocket.sendFailuresRemaining = 1;
    firstSocket.simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    const firstSocketPings = firstSocket.sent.filter((sent) =>
      sent.includes('"type":"ping"')
    );
    expect(firstSocketPings).toHaveLength(0);

    firstSocket.simulateClose();
    // oxlint-disable-next-line avoid-new -- wrapping callback API in promise
    await new Promise((resolve) => {
      setTimeout(resolve, retryConfig.baseDelay + 5);
    });
    await flush();

    const secondSocket = lastSocket();
    expect(secondSocket).not.toBe(firstSocket);
    secondSocket.simulateOpen();
    await flush();

    secondSocket.simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    const secondSocketPings = secondSocket.sent.filter((sent) =>
      sent.includes('"type":"ping"')
    );
    expect(secondSocketPings).toHaveLength(1);

    subscription.unsubscribe();
    await manager.close();
  });

  it("close stops reconnect and closes socket", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    await manager.close();

    expect(lastSocket().closed).toBeTruthy();
    expect(manager.getConnectionState()).toBe("disconnected");
  });

  it("reports error state on WebSocket error", async () => {
    const manager = createManager();

    const states: string[] = [];
    manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateError();
    lastSocket().simulateOpen();
    await connectPromise;

    expect(states).toContain("error");

    await manager.close();
  });

  it("subscribe returns async iterable that yields delta packets", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });

    // Wait for subscribe message to be sent
    await flush();

    // Simulate a delta packet message
    lastSocket().simulateMessage(
      JSON.stringify({
        actions: [
          {
            action: "I",
            data: {},
            id: "5",
            modelId: "i1",
            modelName: "Task",
          },
        ],
        lastSyncId: "5",
      })
    );

    // Wait for async message handling
    await flush();

    const iterator = subscription[Symbol.asyncIterator]();
    const result = await Promise.race([
      iterator.next(),
      // oxlint-disable-next-line avoid-new, param-names -- wrapping callback API in promise; only reject used
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error("timeout"));
        }, 1000);
      }),
    ]);

    expect(result.done).toBeFalsy();
    expect(result.value.lastSyncId).toBe("5");
    expect(result.value.actions).toHaveLength(1);

    subscription.unsubscribe();
    await manager.close();
  });

  // Regression: a packet holding an action this build predates was dropped,
  // and the next packet's lastSyncId then moved the client's cursor past it,
  // losing its changes for good. The stream now fails instead, so the client
  // keeps its cursor and re-bootstraps.
  it("fails the stream on an action this client cannot apply, delivering nothing after it", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await flush();
    socket.simulateMessage(
      JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
    );
    await flush();

    socket.simulateMessage(deltaFrame("5", "I"));
    await flush();
    const first = await iterator.next();
    expect(first.value?.lastSyncId).toBe("5");

    socket.simulateMessage(deltaFrame("6", "X"));
    socket.simulateMessage(deltaFrame("7", "U"));
    await flush();

    await expect(iterator.next()).rejects.toMatchObject({
      action: "X",
      code: "UNSUPPORTED_SYNC_ACTION",
      syncId: "6",
    });
    // Packet 7 must never reach the client: applying it moves the cursor
    // past packet 6, whose changes would then never be fetched again.
    await expect(iterator.next()).rejects.toMatchObject({
      code: "UNSUPPORTED_SYNC_ACTION",
    });

    await manager.close();
  });

  const openSubscription = async (afterSyncId: string) => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId });
    const iterator = subscription[Symbol.asyncIterator]();
    await flush();
    const socket = lastSocket();
    socket.simulateOpen();
    await flush();
    socket.simulateMessage(
      JSON.stringify({ afterSyncId, groups: [], type: "subscribed" })
    );
    await flush();
    return { iterator, manager, socket };
  };

  // Regression: the transport failed the stream on an unsupported action
  // before it looked at the cursor, so a leftover frame from the
  // subscription this one replaced forced an extra re-bootstrap.
  it("ignores an unsupported action at or below the subscription's cursor", async () => {
    const { iterator, manager, socket } = await openSubscription("10");

    // A leftover frame from before the cursor: nothing new in it.
    socket.simulateMessage(deltaFrame("8", "X"));
    // A frame mixing a stale unsupported action with a fresh write.
    socket.simulateMessage(
      JSON.stringify({
        actions: [
          { action: "X", data: {}, id: "10", modelId: "t1", modelName: "Task" },
          { action: "U", data: {}, id: "11", modelId: "t1", modelName: "Task" },
        ],
        lastSyncId: "11",
      })
    );
    socket.simulateMessage(deltaFrame("12", "U"));
    await flush();

    const first = await iterator.next();
    expect(first.value).toMatchObject({
      actions: [{ action: "U", id: "11" }],
      lastSyncId: "11",
    });
    const second = await iterator.next();
    expect(second.value).toMatchObject({
      actions: [{ action: "U", id: "12" }],
      lastSyncId: "12",
    });

    // Above the cursor, the same action still fails the stream.
    socket.simulateMessage(deltaFrame("13", "X"));
    await flush();
    await expect(iterator.next()).rejects.toMatchObject({
      action: "X",
      code: "UNSUPPORTED_SYNC_ACTION",
      syncId: "13",
    });

    await manager.close();
  });

  // Regression: the first action that failed to parse decided the frame, so
  // [X, garbage] failed the stream while [garbage, X] was dropped and the
  // next packet carried the cursor past X. The unsupported action wins in
  // either order: dropping it is the data-loss risk.
  it.each([
    ["unsupported first", true],
    ["garbage first", false],
  ])(
    "fails the stream on an unsupported action next to a malformed one (%s)",
    async (_name, unsupportedFirst) => {
      const { iterator, manager, socket } = await openSubscription("0");
      const unsupported = {
        action: "X",
        data: {},
        id: "6",
        modelId: "t1",
        modelName: "Task",
      };
      // No modelName: malformed, not a newer server's action.
      const garbage = { action: "U", data: {}, id: "5", modelId: "t1" };
      socket.simulateMessage(
        JSON.stringify({
          actions: unsupportedFirst
            ? [unsupported, garbage]
            : [garbage, unsupported],
          lastSyncId: "6",
        })
      );
      socket.simulateMessage(deltaFrame("7", "U"));
      await flush();

      await expect(iterator.next()).rejects.toMatchObject({
        action: "X",
        code: "UNSUPPORTED_SYNC_ACTION",
        syncId: "6",
      });

      await manager.close();
    }
  );

  // Regression: a frame holding a revocation and an action this build
  // predates failed whole on the unknown action, so the client never saw the
  // revocation: no quarantine, and the revoked rows stayed on screen until a
  // backed-off re-bootstrap. The group change now reaches the client, which
  // quarantines and re-bootstraps on it.
  it.each([
    ["group change first", true],
    ["unknown action first", false],
  ])(
    "delivers a group change that shares a frame with an unsupported action (%s)",
    async (_name, groupChangeFirst) => {
      const { iterator, manager, socket } = await openSubscription("0");
      const revocation = {
        action: "S",
        data: { subscribedSyncGroups: ["w2"] },
        id: groupChangeFirst ? "5" : "6",
        modelId: "sync-groups",
        modelName: "SyncGroup",
      };
      const unsupported = {
        action: "X",
        data: {},
        id: groupChangeFirst ? "6" : "5",
        modelId: "t1",
        modelName: "Task",
      };
      socket.simulateMessage(
        JSON.stringify({
          actions: groupChangeFirst
            ? [revocation, unsupported]
            : [unsupported, revocation],
          lastSyncId: "6",
        })
      );
      await flush();

      const first = await iterator.next();
      expect(first.done).toBeFalsy();
      expect(first.value).toMatchObject({
        actions: [
          {
            action: "S",
            data: { subscribedSyncGroups: ["w2"] },
            id: revocation.id,
          },
        ],
        lastSyncId: "6",
      });
      expect(first.value.actions).toHaveLength(1);

      await manager.close();
    }
  );

  it("resolves a pending iterator when unsubscribe is called", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();
    const nextPromise = iterator.next();

    await flush();
    subscription.unsubscribe();

    await expect(nextPromise).resolves.toEqual({
      done: true,
      value: undefined,
    });

    await manager.close();
  });

  it("resolves pending iterators when the manager closes", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({ afterSyncId: "0" });
    const iterator = subscription[Symbol.asyncIterator]();
    const nextPromise = iterator.next();

    await flush();
    await manager.close();

    await expect(nextPromise).resolves.toEqual({
      done: true,
      value: undefined,
    });
    subscription.unsubscribe();
  });

  it("rejects concurrent subscriptions on the same manager", async () => {
    const manager = createManager();
    const subscription = manager.subscribe({ afterSyncId: "0" });

    expect(() => manager.subscribe({ afterSyncId: "1" })).toThrow(
      "only one active delta subscription"
    );

    subscription.unsubscribe();
    await manager.close();
  });

  it("rejects numeric subscribe sync IDs before sending", async () => {
    const manager = createManager();
    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    const subscription = manager.subscribe({
      afterSyncId: 5 as unknown as string,
    });
    const iterator = subscription[Symbol.asyncIterator]();

    await flush();

    expect(lastSocket().sent).toHaveLength(0);
    expect(manager.getConnectionState()).toBe("error");
    await expect(iterator.next()).rejects.toMatchObject({
      code: "INVALID_SUBSCRIPTION_CURSOR",
    });

    await manager.close();
  });

  it("routes live editing messages to yjs callbacks, not subscriptions", async () => {
    const manager = createManager();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    const yjsMessages: unknown[] = [];
    manager.onYjsMessage((msg) => yjsMessages.push(msg));

    const subscription = manager.subscribe({ afterSyncId: "0" });

    await flush();

    lastSocket().simulateMessage(
      JSON.stringify({ data: [1, 2, 3], type: "yjs_update" })
    );

    await flush();

    expect(yjsMessages).toHaveLength(1);
    expect((yjsMessages[0] as Record<string, unknown>).type).toBe("yjs_update");

    subscription.unsubscribe();
    await manager.close();
  });

  it("unsubscribe callback removes listener", async () => {
    const manager = createManager();

    const states: string[] = [];
    const unsubscribe = manager.onConnectionStateChange((state) => {
      states.push(state);
    });

    unsubscribe();

    const connectPromise = manager.connect();
    await flush();
    lastSocket().simulateOpen();
    await connectPromise;

    // No states recorded since we unsubscribed
    expect(states).toHaveLength(0);

    await manager.close();
  });
});

/** The action items of a delta frame, in the shapes the transport takes. */
const frameItems = (raw: unknown): unknown[] => {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== "object" || raw === null) {
    return [];
  }
  const payload = raw as Record<string, unknown>;
  if (
    payload.type === "delta" &&
    payload.packet &&
    typeof payload.packet === "object"
  ) {
    return frameItems(payload.packet);
  }
  if (Array.isArray(payload.actions)) {
    return payload.actions;
  }
  if (payload.action && payload.modelName && payload.modelId) {
    return [payload];
  }
  return [];
};

/**
 * Sync ids of every well-formed action this build predates in a frame,
 * whatever else the frame holds and in whatever order.
 */
const unsupportedSyncIds = (data: string): string[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return [];
  }
  return frameItems(parsed).flatMap((item) => {
    if (typeof item !== "object" || item === null) {
      return [];
    }
    try {
      parseSyncAction(item as Record<string, unknown>);
      return [];
    } catch (error) {
      return isUnsupportedSyncActionError(error)
        ? [(error as unknown as { syncId: string }).syncId]
        : [];
    }
  });
};

describe("WebSocketManager message fuzzing", () => {
  // Frames a server must never send, or sends malformed: none may wedge the
  // stream, throw out of the socket listener, or reach the subscriber as a
  // packet with an id that is not a string-encoded integer.
  const control = new Set(["error", "subscribed"]);
  const frame = fc
    .oneof(
      fc.string(),
      fc.json(),
      fc
        .record(
          {
            actions: fc.array(
              fc.record(
                {
                  action: fc.oneof(
                    fc.constantFrom("I", "U", "X"),
                    fc.anything()
                  ),
                  id: fc.oneof(fc.stringMatching(/^\d{1,4}$/), fc.anything()),
                  modelId: fc.oneof(fc.string(), fc.anything()),
                  modelName: fc.oneof(fc.string(), fc.anything()),
                },
                { requiredKeys: [] }
              )
            ),
            lastSyncId: fc.oneof(fc.stringMatching(/^\d{1,4}$/), fc.anything()),
          },
          { requiredKeys: [] }
        )
        .map((value) => JSON.stringify(value))
    )
    .filter((data) => {
      try {
        const parsed = JSON.parse(data) as { type?: unknown };
        return !(
          typeof parsed === "object" &&
          parsed !== null &&
          control.has(String(parsed.type))
        );
      } catch {
        return true;
      }
    });

  it("drops malformed frames without wedging, and fails only on an unsupported action above the cursor", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(frame, { maxLength: 8 }), async (frames) => {
        const manager = createManager();
        const subscription = manager.subscribe({ afterSyncId: "0" });
        const iterator = subscription[Symbol.asyncIterator]();
        await flush();
        const socket = lastSocket();
        socket.simulateOpen();
        await flush();
        socket.simulateMessage(
          JSON.stringify({ afterSyncId: "0", groups: [], type: "subscribed" })
        );
        await flush();

        for (const data of frames) {
          socket.simulateMessage(data);
        }
        const sentinel = {
          actions: [
            {
              action: "I",
              data: {},
              id: "99999",
              modelId: "m",
              modelName: "Task",
            },
          ],
          lastSyncId: "99999",
        };
        socket.simulateMessage(JSON.stringify(sentinel));
        await flush();

        // A well-formed action this build predates is a newer server, not
        // garbage: above the cursor the stream must fail on it (so the client
        // re-bootstraps) rather than skip it, wherever it sits in its frame,
        // and nothing after it may be delivered. At or below the cursor it is
        // stale and ignored.
        const unsupportedIds = frames.flatMap(unsupportedSyncIds);
        let cursor = "0";

        for (let index = 0; index <= frames.length; index += 1) {
          const next = await Promise.race([
            iterator.next().catch((error: unknown) => ({ error })),
            // oxlint-disable-next-line avoid-new -- bound a wedged stream
            new Promise<"wedged">((resolve) => {
              setTimeout(() => resolve("wedged"), 50);
            }),
          ]);
          expect(next).not.toBe("wedged");
          if (typeof next === "object" && "error" in next) {
            expect(isUnsupportedSyncActionError(next.error)).toBeTruthy();
            const { syncId } = next.error as { syncId: string };
            expect(unsupportedIds).toContain(syncId);
            expect(BigInt(syncId)).toBeGreaterThan(BigInt(cursor));
            break;
          }
          const { value } = next as IteratorResult<{
            actions: { id: string }[];
            lastSyncId: string;
          }>;
          expect(value.lastSyncId).toMatch(/^\d+$/);
          for (const action of value.actions) {
            expect(action.id).toMatch(/^\d+$/);
          }
          if (value.lastSyncId === "99999") {
            for (const syncId of unsupportedIds) {
              expect(BigInt(syncId)).toBeLessThanOrEqual(BigInt(cursor));
            }
            break;
          }
          if (BigInt(value.lastSyncId) > BigInt(cursor)) {
            cursor = value.lastSyncId;
          }
          expect(index).toBeLessThan(frames.length);
        }

        subscription.unsubscribe();
        await manager.close();
      }),
      { numRuns: Number(process.env.STRATASYNC_PROPERTY_RUNS ?? 100) }
    );
  }, 600_000);
});
