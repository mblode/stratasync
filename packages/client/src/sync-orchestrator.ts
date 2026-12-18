import type {
  ConnectionState,
  DeltaPacket,
  SyncClientState,
  SyncId,
  SyncRuntime,
  Transaction,
} from "@stratasync/core";
import {
  getOrCreateClientId,
  ModelRegistry,
  systemRuntime,
} from "@stratasync/core";

import type { IdentityMapRegistry } from "./identity-map.js";
import { AsyncQueue } from "./internal/async-queue.js";
import { Gate } from "./internal/gate.js";
import type { OutboxManager } from "./outbox-manager.js";
import { BootstrapRunner } from "./sync/bootstrap-runner.js";
import type { SyncContext } from "./sync/context.js";
import { SyncCursor } from "./sync/cursor.js";
import { DeltaPipeline } from "./sync/delta-pipeline.js";
import {
  applyPendingTransactionsToIdentityMaps,
  areGroupsEqual,
  excludePrivacyWithheldTransactions,
  preparePendingTransactionsForPrivacySnapshot,
} from "./sync/pending-hydration.js";
import { SyncStateMachine } from "./sync/state.js";
import type {
  StorageAdapter,
  StorageMeta,
  SyncClientEvent,
  SyncClientOptions,
  TransportAdapter,
} from "./types.js";

/**
 * Orchestrates the sync state machine
 */
export class SyncOrchestrator {
  private readonly storage: StorageAdapter;
  private readonly transport: TransportAdapter;
  private readonly identityMaps: IdentityMapRegistry;
  private outboxManager: OutboxManager | null = null;
  private coverageLoader:
    | ((
        modelName: string,
        indexedKey: string,
        keyValue: string
      ) => Promise<void>)
    | null = null;
  private readonly options: SyncClientOptions;
  private readonly runtime: SyncRuntime;
  private readonly registry: ModelRegistry;

  private readonly stateMachine: SyncStateMachine;

  private readonly schemaHash: string;
  private clientId = "";
  private readonly cursor: SyncCursor;
  private groups: string[] = [];
  private transportConnectionCleanup: (() => void) | null = null;

  private deltaSubscription: AsyncIterator<DeltaPacket> | null = null;
  /**
   * Orders delta packets against each other. Each packet's application is
   * funnelled through stateQueue too, so packets and mutations stay serialized
   * against one another (nested queues).
   */
  private packetQueue = new AsyncQueue();
  /**
   * Counting barrier: held while a multi-page catch-up replay is in flight so
   * live subscription packets wait until the replay finishes.
   */
  private deltaReplayGate = new Gate();
  /**
   * Serial executor for state-mutating work (mutations + delta application).
   * Lives as long as the orchestrator: reset() never replaces it, so mutual
   * exclusion holds across stop()/start().
   */
  private readonly stateQueue = new AsyncQueue();
  private running = false;
  private runToken = 0;
  /**
   * A group-change re-bootstrap is owed. Mirrors StorageMeta.groupChangePending
   * so the delta pipeline can gate without a storage read per packet.
   */
  private groupChangePending = false;
  /** See SyncContext.isAddedAccessRebootstrapOwed. */
  private addedAccessRebootstrapOwed = false;
  private privacyWithheldClientTxIds = new Set<string>();
  private readonly emitEvent?: (event: SyncClientEvent) => void;
  private onTransactionConflict?: (tx: Transaction) => void;

  /** Conflict rollbacks deferred until the identity map batch. */
  private deferredConflictTxs: Transaction[] = [];

  private readonly context: SyncContext;
  private readonly bootstrapRunner: BootstrapRunner;
  private readonly deltaPipeline: DeltaPipeline;

  constructor(
    options: SyncClientOptions,
    identityMaps: IdentityMapRegistry,
    emitEvent?: (event: SyncClientEvent) => void
  ) {
    this.options = options;
    this.runtime = options.runtime ?? systemRuntime;
    this.storage = options.storage;
    this.transport = options.transport;
    this.identityMaps = identityMaps;
    this.registry = new ModelRegistry(
      options.schema ?? ModelRegistry.snapshot()
    );
    this.schemaHash = this.registry.getSchemaHash();
    this.groups = options.groups ?? [];
    this.emitEvent = emitEvent;
    this.stateMachine = new SyncStateMachine(emitEvent);
    this.cursor = new SyncCursor(this.storage, this.runtime);

    this.context = this.buildContext();
    this.bootstrapRunner = new BootstrapRunner(this.context);
    this.deltaPipeline = new DeltaPipeline(this.context, {
      applyPendingOutboxTransactions: (authoritativeReplacement) =>
        this.applyPendingOutboxTransactions(authoritativeReplacement),
      commitBootstrap: async (snapshot, runToken) => {
        await this.bootstrapRunner.commitSnapshot(snapshot, runToken);
      },
      fetchBootstrap: (runToken) =>
        this.bootstrapRunner.fetchSnapshot(runToken),
      // Without a lazy loader attached there is nothing to fetch, so fall back
      // to recording the coverage as before.
      loadCoverage: (modelName, indexedKey, keyValue) =>
        this.coverageLoader
          ? this.coverageLoader(modelName, indexedKey, keyValue)
          : this.storage.setPartialIndex(modelName, indexedKey, keyValue),
      processOutboxTransactions: () => this.processOutboxTransactions(),
      runBootstrap: async (runToken) => {
        await this.bootstrapRunner.bootstrap(runToken);
      },
    });

    this.attachTransportConnectionListener();
  }

  private buildContext(): SyncContext {
    return {
      cursor: this.cursor,
      deltaReplayGate: () => this.deltaReplayGate,
      emitEvent: this.emitEvent,
      getClientId: () => this.clientId,
      getConflictHandler: () => this.onTransactionConflict,
      getConnectionState: () => this.stateMachine.connectionState,
      getDeferredConflictTxs: () => this.deferredConflictTxs,
      getDeltaSubscription: () => this.deltaSubscription,
      getGroups: () => this.groups,
      getOutboxManager: () => this.outboxManager,
      getRunToken: () => this.runToken,
      identityMaps: this.identityMaps,
      isAddedAccessRebootstrapOwed: () => this.addedAccessRebootstrapOwed,
      isGroupChangePending: () => this.groupChangePending,
      isRunActive: (runToken) => this.isRunActive(runToken),
      isRunning: () => this.running,
      options: this.options,
      packetQueue: () => this.packetQueue,
      recordError: (error) => this.handleSyncError(error),
      registry: this.registry,
      runWithStateLock: (operation) => this.runWithStateLock(operation),
      runtime: this.runtime,
      schemaHash: this.schemaHash,
      setAddedAccessRebootstrapOwed: (owed) => {
        this.addedAccessRebootstrapOwed = owed;
      },
      setCatchingUp: (catchingUp) =>
        this.stateMachine.setCatchingUp(catchingUp),
      setDeferredConflictTxs: (txs) => {
        this.deferredConflictTxs = txs;
      },
      setDeltaSubscription: (subscription) => {
        this.deltaSubscription = subscription;
      },
      setGroupChangePending: (pending) => {
        this.groupChangePending = pending;
      },
      setGroups: (groups) => {
        this.groups = groups;
      },
      setState: (state) => this.setState(state),
      stateQueue: () => this.stateQueue,
      storage: this.storage,
      transport: this.transport,
    };
  }

  private attachTransportConnectionListener(): void {
    if (this.transportConnectionCleanup) {
      return;
    }

    this.transportConnectionCleanup = this.transport.onConnectionStateChange(
      (state) => {
        const previousState = this.stateMachine.connectionState;
        this.setConnectionState(state);
        this.handleConnectionChange(previousState, state);
      }
    );
  }

  setOutboxManager(outboxManager: OutboxManager | null): void {
    this.outboxManager = outboxManager;
  }

  /**
   * Attaches the fetcher used when a `"C"` action grants coverage of a partial
   * index key. Late-bound because the lazy loader is composed in the client,
   * which needs the orchestrator to exist first.
   */
  setCoverageLoader(
    loader:
      | ((
          modelName: string,
          indexedKey: string,
          keyValue: string
        ) => Promise<void>)
      | null
  ): void {
    this.coverageLoader = loader;
  }

  setConflictHandler(handler: (tx: Transaction) => void): void {
    this.onTransactionConflict = handler;
  }

  /**
   * Gets the current sync state
   */
  get state(): SyncClientState {
    return this.stateMachine.state;
  }

  /**
   * Gets the current connection state
   */
  get connectionState(): ConnectionState {
    return this.stateMachine.connectionState;
  }

  /**
   * Whether a multi-page delta backlog is currently being applied.
   */
  get catchingUp(): boolean {
    return this.stateMachine.catchingUp;
  }

  /**
   * Gets the client ID
   */
  getClientId(): string {
    return this.clientId;
  }

  /**
   * Gets the last sync ID
   */
  getLastSyncId(): SyncId {
    return this.cursor.lastSyncId;
  }

  isGroupChangeReconcilePending(): boolean {
    return this.groupChangePending;
  }

  getGroupChangeReconciliation(): Promise<void> | null {
    return this.deltaPipeline.getGroupChangeReconciliation();
  }

  shouldSuppressPrivacyRollback(tx: Transaction): boolean {
    return (
      this.groupChangePending ||
      (this.privacyWithheldClientTxIds.has(tx.clientTxId) &&
        !this.identityMaps.getMap(tx.modelName).has(tx.modelId))
    );
  }

  /**
   * Gets the first sync ID from the last full bootstrap
   */
  getFirstSyncId(): SyncId {
    return this.cursor.firstSyncId;
  }

  /**
   * Gets the last error
   */
  getLastError(): Error | null {
    return this.stateMachine.lastError;
  }

  /**
   * Starts the sync orchestrator
   */
  async start(): Promise<void> {
    if (this.running) {
      return;
    }

    this.attachTransportConnectionListener();
    this.running = true;
    this.runToken += 1;
    const activeRunToken = this.runToken;

    this.emitEvent?.({ type: "syncStart" });
    this.setState("connecting");

    try {
      await this.openStorage();
      if (!this.isRunActive(activeRunToken)) {
        return;
      }
      const meta = await this.loadMetadata();
      if (!this.isRunActive(activeRunToken)) {
        return;
      }
      await this.configureGroups(meta);
      if (!this.isRunActive(activeRunToken)) {
        return;
      }
      const didBootstrap = await this.bootstrapIfNeeded(meta, activeRunToken);
      if (!this.isRunActive(activeRunToken)) {
        return;
      }
      if (this.groupChangePending) {
        await this.applyPendingOutboxTransactions(true);
        if (!this.isRunActive(activeRunToken)) {
          return;
        }
        await this.storage.setMeta({
          groupChangePending: false,
          updatedAt: this.runtime.now(),
        });
        // A stop() during either await must leave the cancelled run stopped:
        // falling through would mark it "syncing" and open a subscription
        // on a transport reset() already closed.
        if (!this.isRunActive(activeRunToken)) {
          return;
        }
        this.groupChangePending = false;
      }

      // Local data is ready. Mark as syncing so the UI can render
      // cached content immediately without waiting for network ops.
      this.setState("syncing");

      // Network operations run in background, don't block start()
      const subscribeAfterSyncId = this.cursor.lastSyncId;
      this.deltaPipeline.startDeltaSubscription(subscribeAfterSyncId);
      // A full bootstrap leaves the cursor at the server's `lastSyncId` and
      // the subscription was opened from exactly there. TransportAdapter
      // requires `subscribe` to replay everything after that cursor, so
      // anything this fetch could return is already on its way down the
      // stream — and the same contract calls the fetch a "best-effort
      // accelerator", not the thing that closes the gap. Skipping it trades a
      // redundant round trip on the most expensive start path for deltas
      // written in the moments after the snapshot arriving over the socket
      // rather than over HTTP.
      //
      // Every partial path still fetches: `bootstrapIfNeeded` returns false
      // for a local bootstrap, for the offline fallback, and for a remote
      // bootstrap that aborted before persisting, and in each of those the
      // cursor really is behind the present.
      if (!didBootstrap) {
        const catchUp = this.deltaPipeline.catchUpMissedDeltas(
          subscribeAfterSyncId,
          activeRunToken
        );
        // oxlint-disable-next-line prefer-await-to-then, prefer-await-to-callbacks -- fire-and-forget error handler
        catchUp.catch((error) => {
          if (this.isRunActive(activeRunToken)) {
            this.handleSyncError(error);
          }
        });
      }
      // No outbox drain here: outboxManager is attached only after start()
      // resolves (see client.ts createOutboxManager), so this call would be a
      // no-op at startup. The client owns the post-start drain via
      // synchronizeOutboxWithSyncCursor.
    } catch (error) {
      if (this.isRunActive(activeRunToken)) {
        this.handleSyncError(error);
        // A failed start must not leave the orchestrator flagged as running,
        // or the next start() would return early without ever bootstrapping.
        this.running = false;
        this.runToken += 1;
      }
      throw error;
    }
  }

  private async openStorage(): Promise<void> {
    await this.storage.open({
      name: this.options.dbName,
      schema: this.options.schema ?? this.registry.snapshot(),
      userId: this.options.userId,
      userVersion: this.options.userVersion,
      version: this.options.version,
    });
  }

  private async loadMetadata(): Promise<StorageMeta> {
    const meta = await this.storage.getMeta();
    this.groupChangePending = meta.groupChangePending === true;
    this.privacyWithheldClientTxIds = new Set(meta.privacyWithheldClientTxIds);
    this.clientId =
      this.options.clientId ??
      meta.clientId ??
      getOrCreateClientId(`${this.options.dbName ?? "sync-db"}_client_id`);
    this.cursor.hydrate(meta);
    return meta;
  }

  private async configureGroups(meta: StorageMeta): Promise<void> {
    const storedGroups = meta.subscribedSyncGroups ?? [];
    const configuredGroups = this.options.groups ?? storedGroups;
    this.groups = configuredGroups.length > 0 ? configuredGroups : storedGroups;

    if (areGroupsEqual(storedGroups, this.groups)) {
      return;
    }

    this.cursor.resetFirstToLast();
    await this.storage.setMeta({
      firstSyncId: this.cursor.firstSyncId,
      subscribedSyncGroups: this.groups,
      updatedAt: this.runtime.now(),
    });
  }

  private bootstrapIfNeeded(
    meta: StorageMeta,
    runToken: number
  ): Promise<boolean> {
    return this.bootstrapRunner.bootstrapIfNeeded(meta, runToken);
  }

  private async applyPendingOutboxTransactions(
    authoritativeReplacement = false
  ): Promise<void> {
    if (this.groupChangePending && !authoritativeReplacement) {
      return;
    }
    const pending = await this.getActiveOutboxTransactions();
    const meta = await this.storage.getMeta();
    let withheldIds = meta.privacyWithheldClientTxIds ?? [];
    let replayable = excludePrivacyWithheldTransactions(
      pending,
      withheldIds,
      this.identityMaps
    );
    if (authoritativeReplacement) {
      const prepared = preparePendingTransactionsForPrivacySnapshot(
        this.identityMaps,
        pending
      );
      withheldIds = [
        ...new Set([
          ...withheldIds,
          ...prepared.withheld.map((tx) => tx.clientTxId),
        ]),
      ];
      this.privacyWithheldClientTxIds = new Set(withheldIds);
      await Promise.all(
        prepared.changed.map((tx) =>
          this.storage.updateOutboxTransaction(tx.clientTxId, {
            original: undefined,
          })
        )
      );
      await this.storage.setMeta({
        privacyWithheldClientTxIds: withheldIds,
        updatedAt: this.runtime.now(),
      });
      ({ replayable } = prepared);
    }
    this.applyPendingTransactionsToIdentityMaps(replayable);
  }

  private async processOutboxTransactions(): Promise<void> {
    if (!this.outboxManager) {
      return;
    }
    await this.outboxManager.completeUpToSyncId(this.cursor.lastSyncId);
    await this.outboxManager.processPendingTransactions();
    await this.emitOutboxCount();
  }

  private async getActiveOutboxTransactions(): Promise<Transaction[]> {
    if (this.outboxManager) {
      return this.outboxManager.getActiveTransactions();
    }
    // Startup privacy reconciliation runs before the client attaches its
    // outbox manager. Read the durable queue directly so replacement cannot
    // clear the latch without sanitizing those transactions.
    const transactions = await this.storage.getOutbox();
    return transactions.filter(
      (tx) => tx.state !== "completed" && tx.state !== "failed"
    );
  }

  /**
   * Thin delegate to the shared pending-hydration helper. Retained as an
   * instance method so white-box tests can bind it; production code calls the
   * helper directly.
   */
  private applyPendingTransactionsToIdentityMaps(pending: Transaction[]): void {
    applyPendingTransactionsToIdentityMaps(this.identityMaps, pending);
  }

  private async emitOutboxCount(): Promise<void> {
    if (!this.emitEvent) {
      return;
    }
    // oxlint-disable-next-line no-await-expression-member
    const pendingCount = (await this.getActiveOutboxTransactions()).length;
    this.emitEvent({ pendingCount, type: "outboxChange" });
  }

  private handleSyncError(error: unknown): void {
    this.stateMachine.recordError(error);
  }

  private isRunActive(runToken: number): boolean {
    return this.running && this.runToken === runToken;
  }

  /**
   * Stops the sync orchestrator: cancels the run and closes storage.
   */
  async stop(): Promise<void> {
    await this.reset();
    await this.closeStorage();
  }

  /**
   * Closes the storage adapter. Split from `reset()` so the client can let an
   * in-flight `start()` observe the cancelled run token before the store it
   * may still be touching goes away.
   */
  closeStorage(): Promise<void> {
    return this.storage.close();
  }

  /**
   * Cancels the active run (subscription, catch-up, timers) and returns every
   * runtime cursor to its initial state. Storage stays open.
   */
  async reset(): Promise<void> {
    this.running = false;
    this.runToken += 1;

    this.deltaPipeline.reset();
    if (this.deltaSubscription) {
      try {
        await this.deltaSubscription.return?.();
      } catch {
        // Best-effort close while resetting.
      }
      this.deltaSubscription = null;
    }

    this.transportConnectionCleanup?.();
    this.transportConnectionCleanup = null;
    await this.transport.close();
    await this.packetQueue.drain();
    // The packet queue is drained, so a fresh one is equivalent. The state
    // queue is deliberately kept: a state-lock operation of the cancelled run
    // (a mutation, a coverage load) may still be mid-write, and the next run's
    // operations must queue behind it rather than overlap it on a fresh chain.
    // A fresh Gate is open (no holds).
    this.packetQueue = new AsyncQueue();
    this.deltaReplayGate = new Gate();
    this.deferredConflictTxs = [];
    this.clientId = "";
    this.cursor.reset();
    this.groups = this.options.groups ?? [];
    // In-memory only: the persisted latch is what the next start reads, so a
    // stop() across an owed re-bootstrap still forces one on resume.
    this.groupChangePending = false;
    // The held cursor redelivers the group action on resume.
    this.addedAccessRebootstrapOwed = false;
    this.privacyWithheldClientTxIds.clear();
    this.stateMachine.clearError();
    this.stateMachine.setCatchingUp(false);

    this.setConnectionState("disconnected");
    this.setState("disconnected");
  }

  /**
   * Forces an immediate sync
   */
  syncNow(): Promise<void> {
    return this.syncNowForRun();
  }

  /**
   * `syncNow`, optionally bound to one run: once that run is cancelled the
   * fetched page is dropped and nothing further is done on its behalf.
   */
  private async syncNowForRun(
    runToken?: number,
    onOutboxError?: (error: unknown) => void
  ): Promise<void> {
    const isStale = (): boolean =>
      runToken !== undefined && !this.isRunActive(runToken);
    try {
      await this.deltaPipeline.fetchAndApplyDeltaPages(
        this.cursor.lastSyncId,
        runToken === undefined ? {} : { runToken }
      );
    } catch (error) {
      if (
        !isStale() &&
        (await this.deltaPipeline.handleBootstrapRequired(
          error,
          this.deltaSubscription
        ))
      ) {
        return;
      }
      throw error;
    }
    if (isStale()) {
      return;
    }

    // Process pending outbox
    if (this.outboxManager) {
      try {
        await this.outboxManager.processPendingTransactions();
      } catch (error) {
        // The outbox has already requeued what failed and retries it on its
        // own timer; a caller that passes a handler must not be stopped by it.
        if (!onOutboxError) {
          throw error;
        }
        onOutboxError(error);
      }
    }
  }

  /**
   * Subscribes to state changes
   */
  // oxlint-disable-next-line prefer-await-to-callbacks -- event listener registration
  onStateChange(callback: (state: SyncClientState) => void): () => void {
    return this.stateMachine.onStateChange(callback);
  }

  /**
   * Subscribes to connection state changes
   */
  onConnectionStateChange(
    // oxlint-disable-next-line prefer-await-to-callbacks -- event listener registration
    callback: (state: ConnectionState) => void
  ): () => void {
    return this.stateMachine.onConnectionStateChange(callback);
  }

  runWithStateLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.stateQueue.run(operation);
  }

  /**
   * Handles connection state changes
   */
  private handleConnectionChange(
    previousState: ConnectionState,
    state: ConnectionState
  ): void {
    if (
      !this.running ||
      state !== "connected" ||
      previousState === "connected" ||
      this.stateMachine.state === "connecting" ||
      this.stateMachine.state === "bootstrapping"
    ) {
      return;
    }

    // Bind the continuation to this run: `running` alone is true again once
    // a stop()/start() lands mid-sync, and the stale continuation would then
    // open a second subscription and report "syncing" for a run still
    // starting up.
    const { runToken } = this;
    (async () => {
      try {
        // A failed outbox replay must not cost the delta stream: before, it
        // threw out of here before the subscription below reopened, and the
        // client got no server updates until the connection changed again.
        await this.syncNowForRun(runToken, (error) => {
          if (this.isRunActive(runToken)) {
            this.handleSyncError(error);
          }
        });
        // A re-bootstrap that began while this catch-up ran owns the resume:
        // it reopens the stream from the replacement's cursor and reports
        // "syncing" once the replacement is in the identity maps. Doing
        // either here first reopens the stream from the replaced cursor and
        // reports ready on a quarantined store, and since a UI re-reads on
        // that transition, it keeps the empty read after the commit.
        if (
          !this.isRunActive(runToken) ||
          this.groupChangePending ||
          this.stateMachine.state === "bootstrapping"
        ) {
          return;
        }
        if (!this.deltaSubscription) {
          this.deltaPipeline.startDeltaSubscription(this.cursor.lastSyncId);
        }
        this.setState("syncing");
      } catch (error) {
        if (this.isRunActive(runToken)) {
          this.handleSyncError(
            error instanceof Error ? error : new Error("Failed to reconnect")
          );
        }
      }
    })();
  }

  private setState(state: SyncClientState): void {
    this.stateMachine.setState(state);
  }

  private setConnectionState(state: ConnectionState): void {
    this.stateMachine.setConnectionState(state);
  }

  /**
   * Gets the model registry
   */
  getRegistry(): ModelRegistry {
    return this.registry;
  }
}
