// oxlint-disable prefer-await-to-then, prefer-await-to-callbacks -- this module
// drives fire-and-forget background loops and registers iterator callbacks.
import type {
  CancelScheduled,
  DeltaPacket,
  RebaseConflict,
  RebaseOptions,
  SyncAction,
  SyncId,
  Transaction,
} from "@stratasync/core";
import {
  applyDeltas,
  delay,
  isSupportedSyncActionType,
  isSyncIdGreaterThan,
  isUnsupportedSyncActionError,
  rebaseOriginals,
  rebaseTransactions,
  resolveConflictEffect,
  UnsupportedSyncActionError,
} from "@stratasync/core";

import type { BatchOperation, ModelChangeAction } from "../types.js";
import { getModelKey } from "../utils.js";
import type { FetchedSnapshot } from "./bootstrap-runner.js";
import type { SyncContext } from "./context.js";
import {
  applyPendingTransactionsToIdentityMaps,
  excludePrivacyWithheldTransactions,
  touchPendingTransactionTargets,
} from "./pending-hydration.js";

interface DeferredMapOp {
  type: "merge" | "delete";
  modelName: string;
  id: string;
  data?: Record<string, unknown>;
  clientTxId?: string;
  /** Fields the action itself carried; `data` is the whole stored row. */
  actionFields?: readonly string[];
}

/**
 * In-memory resolution of a delta packet, collapsed per `modelName:modelId`.
 *
 * `rows` doubles as a read-through cache (a `null` entry is a cached miss);
 * `deleted` tracks keys removed within the packet; `writes` is the collapsed
 * set of storage operations to flush, one per key.
 */
interface DeltaStaging {
  rows: Map<string, Record<string, unknown> | null>;
  deleted: Set<string>;
  writes: Map<string, BatchOperation>;
}

interface BootstrapRequiredError extends Error {
  code: "BOOTSTRAP_REQUIRED";
}

/** The `modelChange` event a sync or outbox action produces, if any. */
export const resolveModelChangeAction = (
  action: SyncAction["action"]
): ModelChangeAction | null => {
  switch (action) {
    case "I": {
      return "insert";
    }
    case "U": {
      return "update";
    }
    case "D": {
      return "delete";
    }
    case "A": {
      return "archive";
    }
    case "V": {
      return "unarchive";
    }
    default: {
      return null;
    }
  }
};

const isBootstrapRequiredError = (
  error: unknown
): error is BootstrapRequiredError =>
  error instanceof Error &&
  "code" in error &&
  error.code === "BOOTSTRAP_REQUIRED";

/**
 * Upper bound on actions buffered across catch-up pages before flushing.
 * Sized well above the server's 1000-action page so a typical backlog lands in
 * one flush, while a badly stale client still can't buffer unboundedly.
 */
const COALESCED_CATCH_UP_ACTION_LIMIT = 10_000;

/** Delay before resubscribing after the live delta stream fails. */
const RESUBSCRIBE_DELAY_MS = 5000;

/**
 * Delay before retrying a group-change re-bootstrap that failed. The latch is
 * still set, so packets keep being held until an attempt succeeds.
 */
const GROUP_CHANGE_RETRY_DELAY_MS = 5000;

/**
 * Backoff for the re-bootstrap an unsupported action forces. Each one costs a
 * full download, so it is rate-limited by time, not by how many packets went
 * through in between: a newer server that mixes an unknown action into
 * ordinary writes would otherwise drive every old client into one snapshot
 * per unknown action. The first one runs at once; each further one waits this
 * long, doubled per repeat up to the max.
 */
const UNSUPPORTED_DELTA_RETRY_BASE_MS = 5000;
const UNSUPPORTED_DELTA_RETRY_MAX_MS = 5 * 60_000;
/**
 * The backoff resets only after this long without an unsupported action. It
 * is twice the max wait, so a server that keeps sending the action, even one
 * per max-backoff bootstrap, never earns an immediate re-bootstrap again; a
 * one-off action after a long quiet spell still converges at once.
 */
const UNSUPPORTED_DELTA_QUIET_RESET_MS = 2 * UNSUPPORTED_DELTA_RETRY_MAX_MS;

/**
 * A membership change: a group was shared with this user (its history sits
 * before the cursor, so the delta stream will never carry it) or taken away
 * (its rows would otherwise stay cached, silently frozen). Only a full
 * bootstrap, which the server filters on current membership, converges both.
 */
const isGroupChangeAction = (action: SyncAction): boolean =>
  action.action === "G" || action.action === "S";

const getAuthoritativeGroups = (
  actions: SyncAction[]
): string[] | undefined => {
  for (let index = actions.length - 1; index >= 0; index -= 1) {
    const action = actions[index];
    if (!action || !isGroupChangeAction(action)) {
      continue;
    }
    const groups = action.data.subscribedSyncGroups;
    if (
      Array.isArray(groups) &&
      groups.every((group): group is string => typeof group === "string")
    ) {
      return [...new Set(groups)];
    }
  }
  return undefined;
};

/**
 * Collaborators the pipeline calls back into for cross-cutting work the
 * orchestrator still coordinates (bootstrap recovery, sync-group handling,
 * outbox lifecycle).
 */
export interface DeltaPipelineDeps {
  /** Runs a full bootstrap for the given run token. */
  runBootstrap(runToken: number): Promise<void>;
  /** Downloads a snapshot without touching local state. */
  fetchBootstrap(runToken: number): Promise<FetchedSnapshot | null>;
  /** Commits a downloaded snapshot; call under the state lock. */
  commitBootstrap(snapshot: FetchedSnapshot, runToken: number): Promise<void>;
  /** Re-applies pending outbox transactions to identity maps. */
  applyPendingOutboxTransactions(
    authoritativeReplacement?: boolean
  ): Promise<void>;
  /** Completes + processes pending outbox transactions, emits the count. */
  processOutboxTransactions(): Promise<void>;
  /**
   * Loads the rows behind a newly granted partial-index coverage key and
   * records the coverage. Absent until the lazy loader is wired.
   */
  loadCoverage?(
    modelName: string,
    indexedKey: string,
    keyValue: string
  ): Promise<void>;
}

/** A partial-index coverage key granted by a `"C"` action. */
interface CoverageKey {
  modelName: string;
  indexedKey: string;
  keyValue: string;
}

/**
 * Owns the live delta stream: subscription lifecycle, catch-up paging, the
 * replay gate, packet/state queue wiring, applyDeltaPacket (including deferred
 * identity-map ops, echo suppression, rebase/conflict handling), and
 * BOOTSTRAP_REQUIRED recovery. Holds no run token of its own; reads the
 * orchestrator's via the context after every await.
 */
export class DeltaPipeline {
  private readonly ctx: SyncContext;
  private readonly deps: DeltaPipelineDeps;
  /** Coverage keys awaiting a fetch once the state lock is released. */
  private pendingCoverageLoads: CoverageKey[] = [];
  /** Pending resubscribe after a stream failure; cleared on reset. */
  private cancelReconnect: CancelScheduled | null = null;
  /** Guards against stacking group-change re-bootstraps. */
  private groupChangeBootstrapInFlight: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;
  /** Retry of a failed group-change re-bootstrap; cleared on reset. */
  private cancelGroupChangeRetry: CancelScheduled | null = null;
  /**
   * Re-bootstraps forced by an unsupported action since the last quiet
   * period. Drives the backoff; see UNSUPPORTED_DELTA_RETRY_BASE_MS.
   */
  private unsupportedDeltaStrikes = 0;
  /** When an unsupported-action re-bootstrap was last requested. */
  private lastUnsupportedDeltaAt: number | null = null;
  /** A backed-off unsupported-action re-bootstrap; cleared on reset. */
  private cancelUnsupportedDeltaBootstrap: CancelScheduled | null = null;
  private unsupportedDeltaBootstrapInFlight = false;

  constructor(ctx: SyncContext, deps: DeltaPipelineDeps) {
    this.ctx = ctx;
    this.deps = deps;
  }

  /**
   * Drops per-run state: a scheduled resubscribe (which would otherwise fire
   * into a later run and open a second, leaked subscription) and coverage
   * keys collected for a packet that no longer belongs to the active run.
   */
  reset(): void {
    this.clearReconnectTimer();
    this.clearGroupChangeRetryTimer();
    this.cancelUnsupportedDeltaBootstrap?.();
    this.cancelUnsupportedDeltaBootstrap = null;
    this.unsupportedDeltaBootstrapInFlight = false;
    this.unsupportedDeltaStrikes = 0;
    this.groupChangeBootstrapInFlight?.resolve();
    this.groupChangeBootstrapInFlight = null;
    this.pendingCoverageLoads = [];
  }

  private clearGroupChangeRetryTimer(): void {
    this.cancelGroupChangeRetry?.();
    this.cancelGroupChangeRetry = null;
  }

  private clearReconnectTimer(): void {
    this.cancelReconnect?.();
    this.cancelReconnect = null;
  }

  private scheduleResubscribe(runToken: number): void {
    this.clearReconnectTimer();
    this.cancelReconnect = this.ctx.runtime.schedule(() => {
      this.cancelReconnect = null;
      if (this.ctx.isRunActive(runToken) && !this.ctx.getDeltaSubscription()) {
        this.startDeltaSubscription();
      }
    }, RESUBSCRIBE_DELAY_MS);
  }

  private getActiveOutboxTransactions(): Promise<Transaction[]> {
    return (
      this.ctx.getOutboxManager()?.getActiveTransactions() ??
      Promise.resolve([])
    );
  }

  /**
   * Drops the handle to `subscription` (the current one by default) and closes
   * it. Every handle leaves through here: a transport may hold only one open
   * delta stream (`WebSocketManager` does), so a handle dropped without
   * `return()` leaves a stream the next subscribe collides with. `return()`
   * is called before the first await, so the transport has released the
   * stream by the time a caller that does not await subscribes again.
   */
  private async releaseDeltaSubscription(
    subscription: AsyncIterator<DeltaPacket> | null = this.ctx.getDeltaSubscription()
  ): Promise<void> {
    if (!subscription) {
      return;
    }
    if (this.ctx.getDeltaSubscription() === subscription) {
      this.ctx.setDeltaSubscription(null);
    }
    try {
      await subscription.return?.();
    } catch {
      // Best-effort close of the existing iterator.
    }
  }

  /**
   * Starts the delta subscription, closing any current one first.
   */
  startDeltaSubscription(
    afterSyncId: SyncId = this.ctx.cursor.lastSyncId
  ): void {
    this.releaseDeltaSubscription();
    const subscription = this.ctx.transport.subscribe({
      afterSyncId,
      groups: this.ctx.getGroups(),
    });

    this.ctx.setDeltaSubscription(subscription[Symbol.asyncIterator]());

    // Process deltas in background. The loop handles its own stream errors;
    // anything escaping here came from the error path itself, so surface it.
    const runToken = this.ctx.getRunToken();
    this.processDeltaStream().catch((error: unknown) => {
      if (this.ctx.isRunActive(runToken)) {
        this.ctx.recordError(error);
      }
    });
  }

  async restartDeltaSubscription(afterSyncId: SyncId): Promise<void> {
    await this.releaseDeltaSubscription();
    this.startDeltaSubscription(afterSyncId);
  }

  /**
   * Processes the delta stream.
   */
  private async processDeltaStream(): Promise<void> {
    const subscription = this.ctx.getDeltaSubscription();
    if (!subscription) {
      return;
    }
    const runToken = this.ctx.getRunToken();
    const { snapshot } = this.ctx.cursor;

    try {
      while (this.ctx.isRunActive(runToken)) {
        await this.ctx.deltaReplayGate().whenOpen();

        if (this.ctx.getDeltaSubscription() !== subscription) {
          break;
        }

        const { value, done } = await subscription.next();
        if (done) {
          // Bound to this loop's run and subscription: after a stop()+start()
          // (or a replacement subscription) the stream that ended is no
          // longer ours to reopen, and reopening it would leak a second one.
          const shouldRestart =
            this.ctx.isRunActive(runToken) &&
            this.ctx.getDeltaSubscription() === subscription &&
            this.ctx.getConnectionState() === "connected";
          if (this.ctx.getDeltaSubscription() === subscription) {
            this.ctx.setDeltaSubscription(null);
          }
          if (shouldRestart) {
            this.startDeltaSubscription(this.ctx.cursor.lastSyncId);
          }
          break;
        }

        await this.ctx.deltaReplayGate().whenOpen();
        if (this.ctx.getDeltaSubscription() !== subscription) {
          break;
        }
        await this.enqueueDeltaPacket(value, snapshot);
      }
    } catch (error) {
      if (this.ctx.isRunActive(runToken)) {
        if (await this.handleBootstrapRequired(error, subscription)) {
          return;
        }
        this.ctx.recordError(error);
        this.scheduleResubscribe(runToken);
      }
    } finally {
      // An error from packet application leaves the transport's stream open.
      await this.releaseDeltaSubscription(subscription);
    }
  }

  /**
   * Recovers from a stream or catch-up error that only a re-bootstrap fixes:
   * a cursor the server no longer serves (`BOOTSTRAP_REQUIRED`), or an action
   * this client predates (`UNSUPPORTED_SYNC_ACTION`). Returns false for any
   * other error, which the caller handles.
   */
  async handleBootstrapRequired(
    error: unknown,
    subscription: AsyncIterator<DeltaPacket> | null
  ): Promise<boolean> {
    if (!this.ctx.isRunActive(this.ctx.getRunToken())) {
      return false;
    }
    if (isUnsupportedSyncActionError(error)) {
      await this.handleUnsupportedSyncAction(error, subscription);
      return true;
    }
    if (!isBootstrapRequiredError(error)) {
      return false;
    }

    // The error may come from HTTP catch-up while this stream is still live.
    await this.releaseDeltaSubscription(subscription);

    try {
      await this.requestGroupChangeBootstrap();
    } catch (recoveryError) {
      this.ctx.recordError(recoveryError);
    }
    return true;
  }

  /**
   * A packet held an action this client predates (a newer server). None of
   * it was applied and the cursor did not move, so nothing is lost yet; but
   * skipping it would let the next packet carry the cursor past it for good.
   * Close the stream, say why (a `syncError` naming the action), and
   * re-bootstrap: a bootstrap returns rows, not actions, so the client
   * converges without understanding the action.
   */
  private async handleUnsupportedSyncAction(
    error: Error,
    subscription: AsyncIterator<DeltaPacket> | null
  ): Promise<void> {
    const runToken = this.ctx.getRunToken();
    await this.releaseDeltaSubscription(subscription);
    if (!this.ctx.isRunActive(runToken)) {
      return;
    }
    this.ctx.recordError(error);
    this.scheduleUnsupportedDeltaBootstrap(runToken);
  }

  private scheduleUnsupportedDeltaBootstrap(runToken: number): void {
    if (
      this.cancelUnsupportedDeltaBootstrap ||
      this.unsupportedDeltaBootstrapInFlight ||
      !this.ctx.isRunActive(runToken)
    ) {
      return;
    }
    // An owed group-change re-bootstrap converges this too, and it keeps the
    // quarantine a group change may need.
    if (this.isGroupChangeOwed()) {
      this.scheduleGroupChangeBootstrap(runToken);
      return;
    }
    const now = this.ctx.runtime.now();
    if (
      this.lastUnsupportedDeltaAt !== null &&
      now - this.lastUnsupportedDeltaAt >= UNSUPPORTED_DELTA_QUIET_RESET_MS
    ) {
      this.unsupportedDeltaStrikes = 0;
    }
    this.lastUnsupportedDeltaAt = now;
    const strikes = this.unsupportedDeltaStrikes;
    this.unsupportedDeltaStrikes += 1;
    if (strikes === 0) {
      this.runUnsupportedDeltaBootstrap(runToken);
      return;
    }
    const wait = Math.min(
      UNSUPPORTED_DELTA_RETRY_BASE_MS * 2 ** (strikes - 1),
      UNSUPPORTED_DELTA_RETRY_MAX_MS
    );
    this.cancelUnsupportedDeltaBootstrap = this.ctx.runtime.schedule(() => {
      this.cancelUnsupportedDeltaBootstrap = null;
      this.runUnsupportedDeltaBootstrap(runToken);
    }, wait);
  }

  private runUnsupportedDeltaBootstrap(runToken: number): void {
    if (!this.ctx.isRunActive(runToken)) {
      return;
    }
    this.unsupportedDeltaBootstrapInFlight = true;
    let failed = false;
    this.bootstrapAndResume(runToken)
      .catch((error: unknown) => {
        failed = true;
        if (this.ctx.isRunActive(runToken)) {
          this.ctx.recordError(error);
        }
      })
      .finally(() => {
        // reset() already cleared the flag for a cancelled run.
        if (!this.ctx.isRunActive(runToken)) {
          return;
        }
        this.unsupportedDeltaBootstrapInFlight = false;
        // The stream is still closed and the cursor still below the packet:
        // try again, backing off.
        if (failed) {
          this.scheduleUnsupportedDeltaBootstrap(runToken);
        }
      });
  }

  /**
   * Runs a full bootstrap under the state lock, re-applies the outbox, then
   * resumes the live stream from the new cursor. Shared by cursor-too-old
   * recovery and by group-change reconciliation.
   */
  private async bootstrapAndResume(runToken: number): Promise<void> {
    // A re-bootstrap that only adds access quarantines nothing, so writes may
    // go on while it downloads: fetch outside the state lock and commit under
    // it, as the Swift SDK does. A write made meanwhile is in the outbox and
    // is replayed after the commit. Holding the lock across the download
    // would stall every write until the snapshot arrived.
    const prefetched =
      this.ctx.isAddedAccessRebootstrapOwed() &&
      !this.ctx.isGroupChangePending()
        ? await this.deps.fetchBootstrap(runToken)
        : null;
    await this.ctx.runWithStateLock(async () => {
      // The lock may only be granted after a stop()+start(): never run this
      // run's recovery under the next run's token.
      if (!this.ctx.isRunActive(runToken)) {
        return;
      }
      // A group change that may revoke access can arrive during the
      // download; it needs a snapshot taken after it, under the lock.
      await (prefetched && !this.ctx.isGroupChangePending()
        ? this.deps.commitBootstrap(prefetched, runToken)
        : this.deps.runBootstrap(runToken));
      if (!this.ctx.isRunActive(runToken)) {
        return;
      }
      this.ctx.setAddedAccessRebootstrapOwed(false);
      const privacyReconcile = this.ctx.isGroupChangePending();
      await this.deps.applyPendingOutboxTransactions(privacyReconcile);
      if (privacyReconcile) {
        // Pending rollback data and withheld IDs are durable now. Clear the
        // latch in storage before opening ordinary packet application again.
        await this.ctx.storage.setMeta({
          groupChangePending: false,
          updatedAt: this.ctx.runtime.now(),
        });
        this.ctx.setGroupChangePending(false);
      }
    });

    if (!this.ctx.isRunActive(runToken)) {
      return;
    }

    // A failed outbox replay must not cost the delta stream, as on the
    // reconnect path: the outbox has already requeued what failed and retries
    // it on its own timer, while a stream left closed here missed every later
    // server change until the connection changed again.
    try {
      await this.deps.processOutboxTransactions();
    } catch (error) {
      if (this.ctx.isRunActive(runToken)) {
        this.ctx.recordError(error);
      }
    }
    // `isRunning()` is true again once the next start() ran, so only the run
    // token tells this continuation apart from the next run's own resume.
    if (!this.ctx.isRunActive(runToken)) {
      return;
    }
    if (!this.ctx.getDeltaSubscription()) {
      this.startDeltaSubscription(this.ctx.cursor.lastSyncId);
    }
    this.ctx.setState("syncing");
  }

  /**
   * Latches the group-change reconcile and schedules the full re-bootstrap it
   * requires.
   *
   * Called from inside packet application, which holds the state lock, so the
   * bootstrap itself runs on a detached task: it takes that lock again. The
   * latch is persisted first, so a stop() before the task lands still leaves
   * the next start owing the bootstrap, and it is only cleared by a bootstrap
   * that completes (see BootstrapRunner.bootstrap).
   */
  private async requestGroupChangeBootstrap(
    authoritativeGroups?: string[]
  ): Promise<void> {
    const wasPending = this.ctx.isGroupChangePending();
    // A change that adds a group and keeps every group the current snapshot
    // was taken under revoked nothing, so every cached row is still
    // authorized. It only needs the new groups' history: leave the store
    // visible and writable, and re-bootstrap without quarantine. An unknown
    // old or new set counts as a removal. So does an unchanged set: a server
    // sends one when rows moved between groups (a task into a private
    // project), and those rows may be gone from this user's view. The Swift
    // SDK treats an unchanged set as additive; this is the stricter reading.
    const knownGroups = this.ctx.getGroups();
    const onlyAddsAccess =
      authoritativeGroups !== undefined &&
      knownGroups.length > 0 &&
      knownGroups.every((group) => authoritativeGroups.includes(group)) &&
      authoritativeGroups.some((group) => !knownGroups.includes(group));
    if (authoritativeGroups) {
      this.ctx.setGroups(authoritativeGroups);
    }
    if (!wasPending && onlyAddsAccess) {
      await this.ctx.storage.setMeta({
        subscribedSyncGroups: authoritativeGroups,
        updatedAt: this.ctx.runtime.now(),
      });
      // In memory only: the cursor stays below the group action until the
      // bootstrap lands, so a restart before then receives it again.
      this.ctx.setAddedAccessRebootstrapOwed(true);
      this.scheduleGroupChangeBootstrap(this.ctx.getRunToken());
      return;
    }
    const pendingMeta = wasPending ? {} : { groupChangePending: true };
    await this.ctx.storage.setMeta({
      ...(authoritativeGroups
        ? { subscribedSyncGroups: authoritativeGroups }
        : {}),
      ...pendingMeta,
      updatedAt: this.ctx.runtime.now(),
    });
    if (!wasPending) {
      this.ctx.setGroupChangePending(true);
      // The current identity maps were built under authority the server just
      // invalidated. Quarantine them immediately while keeping persisted rows
      // intact until the replacement snapshot commits atomically. The durable
      // latch prevents those rows from being hydrated after a restart.
      this.ctx.identityMaps.batch(() => {
        this.ctx.identityMaps.clearAll();
      });
    }
    this.scheduleGroupChangeBootstrap(this.ctx.getRunToken());
  }

  /** A group-change re-bootstrap is owed, quarantined or not. */
  private isGroupChangeOwed(): boolean {
    return (
      this.ctx.isGroupChangePending() || this.ctx.isAddedAccessRebootstrapOwed()
    );
  }

  private scheduleGroupChangeBootstrap(runToken: number): void {
    if (this.groupChangeBootstrapInFlight || !this.ctx.isRunActive(runToken)) {
      return;
    }
    // oxlint-disable-next-line consistent-function-scoping -- assigned synchronously by the Promise executor
    let resolveReconciliation: () => void = () => {
      /* Replaced synchronously before the waiter is exposed. */
    };
    // oxlint-disable-next-line avoid-new -- settlement also comes from lifecycle reset
    const promise = new Promise<void>((resolve) => {
      resolveReconciliation = resolve;
    });
    const reconciliation = { promise, resolve: resolveReconciliation };
    this.groupChangeBootstrapInFlight = reconciliation;
    this.runGroupChangeBootstrap(runToken)
      .catch((error: unknown) => {
        if (this.ctx.isRunActive(runToken)) {
          this.ctx.recordError(error);
        }
      })
      .finally(() => {
        reconciliation.resolve();
        if (this.groupChangeBootstrapInFlight !== reconciliation) {
          return;
        }
        this.groupChangeBootstrapInFlight = null;
        // A failed attempt leaves the latch set; keep trying while this run
        // is alive, because every packet is being held until it lands.
        if (this.ctx.isRunActive(runToken) && this.isGroupChangeOwed()) {
          this.clearGroupChangeRetryTimer();
          this.cancelGroupChangeRetry = this.ctx.runtime.schedule(() => {
            this.cancelGroupChangeRetry = null;
            this.scheduleGroupChangeBootstrap(runToken);
          }, GROUP_CHANGE_RETRY_DELAY_MS);
        }
      });
  }

  getGroupChangeReconciliation(): Promise<void> | null {
    return this.groupChangeBootstrapInFlight?.promise ?? null;
  }

  private async runGroupChangeBootstrap(runToken: number): Promise<void> {
    // Close the live stream first. The old iterator would otherwise keep
    // consuming (and holding) packets against a cursor the bootstrap is about
    // to replace, and the resume below opens a fresh one from the new cursor.
    await this.releaseDeltaSubscription();
    if (!this.ctx.isRunActive(runToken)) {
      return;
    }
    await this.bootstrapAndResume(runToken);
  }

  /**
   * Best-effort catch-up for the gap between a stored cursor and the present.
   *
   * Only the warm start calls this: a run that took a full snapshot already
   * has its cursor at the server's `lastSyncId`, and the subscription opened
   * from that same id replays anything after it (see the comment at the call
   * site in `sync-orchestrator.ts`). Failing here loses nothing — the stream
   * is what closes the gap; this only closes it sooner.
   */
  async catchUpMissedDeltas(
    afterSyncId: SyncId,
    runToken: number
  ): Promise<void> {
    try {
      await this.fetchAndApplyDeltaPages(afterSyncId, {
        maxAttempts: 2,
        runToken,
        suppressFetchErrors: true,
      });
    } catch (error) {
      if (this.ctx.isRunActive(runToken)) {
        if (
          await this.handleBootstrapRequired(
            error,
            this.ctx.getDeltaSubscription()
          )
        ) {
          return;
        }
        this.ctx.recordError(error);
      }
    }
  }

  /**
   * Fetches deltas page by page and applies them.
   *
   * Pages are buffered and applied as one merged packet so a multi-page
   * backlog lands in a single identity-map batch — one render — instead of
   * stepping the UI visibly through each page. The buffer is capped so a very
   * stale client stays memory-bounded; it flushes on the cap, on the last
   * page, and whenever paging stops.
   */
  async fetchAndApplyDeltaPages(
    afterSyncId: SyncId,
    options: {
      maxAttempts?: number;
      runToken?: number;
      suppressFetchErrors?: boolean;
    } = {}
  ): Promise<void> {
    let nextAfterSyncId = afterSyncId;
    let releaseBarrier: (() => void) | null = null;
    let buffered: SyncAction[] = [];
    let bufferedLastSyncId: SyncId | null = null;
    const { snapshot } = this.ctx.cursor;

    const flush = async (): Promise<void> => {
      if (bufferedLastSyncId === null) {
        return;
      }
      if (
        options.runToken !== undefined &&
        !this.ctx.isRunActive(options.runToken)
      ) {
        // The run that fetched these pages is gone (fetchDeltaPage returns
        // null once it is). Never apply them inside a later run: its cursor,
        // groups and storage may differ, and the next run re-fetches anyway.
        buffered = [];
        bufferedLastSyncId = null;
        return;
      }
      const merged: DeltaPacket = {
        actions: buffered,
        lastSyncId: bufferedLastSyncId,
      };
      buffered = [];
      bufferedLastSyncId = null;
      await this.enqueueDeltaPacket(merged, snapshot);
    };

    try {
      while (true) {
        const packet = await this.fetchDeltaPage(nextAfterSyncId, options);
        if (!packet) {
          await flush();
          return;
        }

        if (
          options.runToken !== undefined &&
          !this.ctx.isRunActive(options.runToken)
        ) {
          // Drop the buffer: the cursor never advanced, so the next run
          // re-fetches these deltas from the same point.
          return;
        }

        if (packet.hasMore && !releaseBarrier) {
          releaseBarrier = this.ctx.deltaReplayGate().hold();
          this.ctx.setCatchingUp(true);
        }

        buffered.push(...packet.actions);
        bufferedLastSyncId = packet.lastSyncId;

        if (
          !packet.hasMore ||
          !isSyncIdGreaterThan(packet.lastSyncId, nextAfterSyncId)
        ) {
          await flush();
          return;
        }

        if (buffered.length >= COALESCED_CATCH_UP_ACTION_LIMIT) {
          await flush();
        }

        nextAfterSyncId = packet.lastSyncId;
      }
    } finally {
      if (releaseBarrier) {
        releaseBarrier();
        this.ctx.setCatchingUp(false);
      }
    }
  }

  private async fetchDeltaPage(
    afterSyncId: SyncId,
    options: {
      maxAttempts?: number;
      runToken?: number;
      suppressFetchErrors?: boolean;
    }
  ): Promise<DeltaPacket | null> {
    const maxAttempts = options.maxAttempts ?? 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (
        options.runToken !== undefined &&
        !this.ctx.isRunActive(options.runToken)
      ) {
        return null;
      }

      try {
        return await this.ctx.transport.fetchDeltas(
          afterSyncId,
          undefined,
          this.ctx.getGroups()
        );
      } catch (error) {
        // Neither goes away on a retry, and suppressing either would leave
        // the stream to meet it again: both need a re-bootstrap.
        if (
          isBootstrapRequiredError(error) ||
          isUnsupportedSyncActionError(error)
        ) {
          throw error;
        }
        const isLastAttempt = attempt >= maxAttempts - 1;
        if (
          isLastAttempt ||
          (options.runToken !== undefined &&
            !this.ctx.isRunActive(options.runToken))
        ) {
          if (options.suppressFetchErrors) {
            return null;
          }
          throw error;
        }
        await delay(this.ctx.runtime, 300 * (attempt + 1));
      }
    }

    return null;
  }

  /**
   * `snapshot` is the cursor snapshot the packet was read against. A packet
   * waits here for the state lock, which a re-bootstrap holds while it
   * replaces the snapshot, and is dropped if that happened. The replacement
   * already reflects everything in it, a group change included, and the
   * stream reopens from the replacement's cursor for anything newer. Applying
   * it would re-run that group change against the fresh snapshot: clear the
   * identity maps again and bootstrap again.
   */
  private enqueueDeltaPacket(
    packet: DeltaPacket,
    snapshot: number
  ): Promise<void> {
    // packetQueue serializes packets against each other; the nested state-lock
    // run keeps packet application serialized against mutations too.
    return this.ctx.packetQueue().run(async () => {
      if (!this.ctx.isRunning()) {
        return;
      }
      await this.ctx.runWithStateLock(async () => {
        if (this.ctx.cursor.snapshot === snapshot) {
          await this.applyDeltaPacket(packet);
        }
      });
      // Outside the state lock: coverage fetches take it themselves, and it
      // is not reentrant.
      await this.drainPendingCoverageLoads();
    });
  }

  /**
   * Applies a delta packet to local state.
   *
   * Identity map mutations are deferred and applied in a single batch at the
   * end so that MobX observers never see an intermediate state where server
   * data has been written but pending local (outbox) changes have not yet been
   * re-applied.
   */
  private async applyDeltaPacket(packet: DeltaPacket): Promise<void> {
    // Group actions are invalidations rather than ordinary model deltas. A
    // server may redeliver one after the general cursor has moved (for example,
    // when live delivery was missed but a later authorized action arrived), so
    // inspect the received packet before filtering stale model actions. The
    // payload is the server's full current authorized group list and must be
    // adopted before the replacement bootstrap is requested.
    if (packet.actions.some(isGroupChangeAction)) {
      await this.requestGroupChangeBootstrap(
        getAuthoritativeGroups(packet.actions)
      );
      return;
    }

    // Nothing is applied while a group-change re-bootstrap is owed, so the
    // cursor cannot move past the group action. If it did, and the bootstrap
    // then failed, an ordinary reconnect would resume from a cursor beyond
    // the action and it would never be redelivered: the membership change
    // would be lost, which is exactly what the durable action exists to
    // prevent. The cost is a little redelivery once the bootstrap lands.
    if (this.isGroupChangeOwed()) {
      this.scheduleGroupChangeBootstrap(this.ctx.getRunToken());
      return;
    }

    const latestAppliedSyncId = this.ctx.cursor.lastSyncId;
    const nextActions = packet.actions.filter((action) =>
      isSyncIdGreaterThan(action.id, latestAppliedSyncId)
    );
    const filteredPacket: DeltaPacket = {
      ...packet,
      actions: nextActions,
    };

    // An action this client predates (a newer server, through a transport
    // that does not decode actions itself). Applying the rest and advancing
    // would carry the cursor past it and lose it for good, so apply none of
    // the packet; the stream's error path re-bootstraps.
    const unsupported = nextActions.find(
      (action) => !isSupportedSyncActionType(action.action)
    );
    if (unsupported) {
      throw new UnsupportedSyncActionError({
        action: unsupported.action,
        modelId: unsupported.modelId,
        modelName: unsupported.modelName,
        syncId: unsupported.id,
      });
    }

    // Checked before anything is applied: a re-bootstrap replaces local state
    // wholesale, so persisting this packet first would be wasted work against
    // a cursor about to be discarded.
    if (filteredPacket.actions.length === 0) {
      await this.handleEmptyPacket(filteredPacket);
      return;
    }

    await this.ctx.storage.addSyncActions(filteredPacket.actions);

    const activeTransactions = await this.getActiveOutboxTransactions();

    // rebasePendingTransactions may detect conflicts and defer rollbacks
    // into the context's deferred-conflict list (processed in the batch below).
    await this.rebasePendingTransactions(
      activeTransactions,
      filteredPacket.actions
    );
    await this.handleCoverageActions(filteredPacket.actions);

    // Write to storage and collect identity map ops (no MobX reactions yet).
    const deferredOps: DeferredMapOp[] = [];
    await this.collectDeferredDeltaOps(filteredPacket.actions, deferredOps);

    // The cursor this packet moves to. It is persisted only after the
    // identity-map batch below: if any step in between throws (an outbox
    // storage write, getMeta, the conflict handler), the cursor still sits
    // below the packet, so the resubscribe/catch-up redelivers it and the
    // in-memory maps catch up. Advancing first left storage and cursor correct
    // but the maps permanently behind, since a packet at or below the cursor
    // is filtered as stale. The rows are already durable, so the persisted
    // cursor still never passes rows that are not on disk.
    const nextSyncId = isSyncIdGreaterThan(
      filteredPacket.lastSyncId,
      this.ctx.cursor.lastSyncId
    )
      ? filteredPacket.lastSyncId
      : this.ctx.cursor.lastSyncId;

    // Snapshot the instance-local clientTxIds for echo suppression BEFORE
    // finishOutboxProcessing confirms (and therefore removes) them. Echo
    // suppression must see the pre-removal set so that own optimistic echoes
    // are still recognised in this same packet.
    // Reading from shared storage (IndexedDB) would instead include cross-tab
    // transactions, incorrectly suppressing identity map merges for them.
    const localTxIds = new Set<string>(
      this.ctx.getOutboxManager()?.getLocalClientTxIds()
    );

    // Confirmation removes these transactions, so record what each one wrote now.
    const ownWrittenFields = new Map<string, ReadonlySet<string>>();
    for (const tx of activeTransactions) {
      if (localTxIds.has(tx.clientTxId)) {
        ownWrittenFields.set(tx.clientTxId, new Set(Object.keys(tx.payload)));
      }
    }

    await this.finishOutboxProcessing(filteredPacket.actions, nextSyncId);

    const ownClientTxIds = DeltaPipeline.buildOwnClientTxIds(
      filteredPacket.actions,
      localTxIds
    );

    // Apply identity map changes in a single MobX action so observers
    // only see the final state (server data + pending local changes).
    // Deferred conflict rollbacks are processed here too, inside the
    // batch, so their intermediate deletes are never visible.
    const pending = await this.getActiveOutboxTransactions();
    const privacyMeta = await this.ctx.storage.getMeta();
    const { privacyWithheldClientTxIds } = privacyMeta;
    const replayPending = !this.ctx.isGroupChangePending();

    this.ctx.identityMaps.batch(() => {
      const replayablePending = replayPending
        ? excludePrivacyWithheldTransactions(
            pending,
            privacyWithheldClientTxIds,
            this.ctx.identityMaps
          )
        : [];
      touchPendingTransactionTargets(this.ctx.identityMaps, replayablePending);

      // Process conflict rollbacks inside the batch.  This ensures that
      // the rollback's map.delete() and the subsequent server merge's
      // map.merge() are in the same runInAction, so microtask-scheduled
      // refreshSync only fires after both have completed.
      // Also remove rolled-back clientTxIds from ownClientTxIds so the
      // server merge's modelChange event emits properly for the model.
      // Taken before the handler runs, so a throw here cannot leave these
      // rollbacks queued to run a second time on the redelivered packet.
      const deferredConflictTxs = this.ctx.getDeferredConflictTxs();
      this.ctx.setDeferredConflictTxs([]);
      const conflictHandler = this.ctx.getConflictHandler();
      for (const tx of deferredConflictTxs) {
        conflictHandler?.(tx);
        if (tx.clientTxId) {
          ownClientTxIds.delete(tx.clientTxId);
        }
      }

      // An own echo may only be skipped while nothing else in this packet has
      // written the row: an earlier foreign row predates our write, so once it
      // is merged the echo row is the only thing that restores our value (the
      // echoed tx is confirmed and no longer replayed below).
      const writtenKeys = new Set<string>();
      for (const op of deferredOps) {
        const map = this.ctx.identityMaps.getMap(op.modelName);
        const key = getModelKey(op.modelName, op.id);
        const isOwnOptimisticEcho =
          op.type === "merge" &&
          typeof op.clientTxId === "string" &&
          ownClientTxIds.has(op.clientTxId) &&
          !writtenKeys.has(key) &&
          map.has(op.id);
        if (isOwnOptimisticEcho) {
          // The optimistic values already stand, but fields the server derived
          // on this write (a revision, a sequence number) arrive only here.
          const derived = DeltaPipeline.serverDerivedFields(
            op,
            ownWrittenFields.get(op.clientTxId as string)
          );
          if (derived) {
            map.merge(op.id, derived, { serialized: true });
          }
          continue;
        }
        if (op.type === "merge" && op.data) {
          map.merge(op.id, op.data, { serialized: true });
          writtenKeys.add(key);
        } else if (op.type === "delete") {
          map.delete(op.id);
          writtenKeys.add(key);
        }
      }
      applyPendingTransactionsToIdentityMaps(
        this.ctx.identityMaps,
        replayablePending
      );
    });

    // An applied packet does not reset the unsupported-action backoff: only
    // a quiet period does (UNSUPPORTED_DELTA_QUIET_RESET_MS).
    const syncCursorAdvanced = await this.updateSyncMetadata(nextSyncId);

    this.emitModelChangeEvents(filteredPacket.actions, ownClientTxIds);
    await this.emitOutboxCount();
    if (syncCursorAdvanced) {
      this.ctx.emitEvent?.({
        lastSyncId: this.ctx.cursor.lastSyncId,
        type: "syncComplete",
      });
    }
  }

  private async handleEmptyPacket(packet: DeltaPacket): Promise<void> {
    const syncCursorAdvanced = await this.updateSyncMetadata(packet.lastSyncId);
    const outboxManager = this.ctx.getOutboxManager();
    if (outboxManager) {
      await outboxManager.completeUpToSyncId(this.ctx.cursor.lastSyncId);
    }
    await this.emitOutboxCount();
    if (syncCursorAdvanced) {
      this.ctx.emitEvent?.({
        lastSyncId: this.ctx.cursor.lastSyncId,
        type: "syncComplete",
      });
    }
  }

  /**
   * Build set of own-action keys for transactions that this local runtime
   * already applied optimistically and then saw confirmed by the server.
   *
   * Uses the instance-local set of clientTxIds (in-memory, not from shared
   * storage) so that cross-tab transactions sharing the same IndexedDB are
   * not incorrectly treated as own optimistic echoes.
   */
  /** Echo fields the transaction did not write; undefined when there are none. */
  private static serverDerivedFields(
    op: DeferredMapOp,
    written: ReadonlySet<string> | undefined
  ): Record<string, unknown> | undefined {
    if (!(op.data && op.actionFields && written)) {
      return undefined;
    }
    const derived: Record<string, unknown> = {};
    let found = false;
    for (const field of op.actionFields) {
      if (field !== "id" && !written.has(field) && field in op.data) {
        derived[field] = op.data[field];
        found = true;
      }
    }
    return found ? derived : undefined;
  }

  private static buildOwnClientTxIds(
    actions: SyncAction[],
    localTxIds: ReadonlySet<string>
  ): Set<string> {
    const clientTxIds = new Set<string>();
    for (const action of actions) {
      if (action.clientTxId && localTxIds.has(action.clientTxId)) {
        clientTxIds.add(action.clientTxId);
      }
    }
    return clientTxIds;
  }

  /**
   * Creates a delta target backed by an in-memory staging area rather than by
   * storage directly.
   *
   * Writing straight through would cost two IndexedDB transactions per action
   * (a `get` then a `put`, each opening its own transaction), so a 1000-action
   * catch-up page meant ~2000 serialized round trips. Staging lets the whole
   * packet resolve in memory and land as a single `writeBatch`.
   */
  private createStagingDeltaTarget(
    staging: DeltaStaging,
    ops: DeferredMapOp[],
    action: SyncAction
  ) {
    const read = async (
      modelName: string,
      id: string
    ): Promise<Record<string, unknown> | null> => {
      const key = getModelKey(modelName, id);
      if (staging.rows.has(key)) {
        return staging.rows.get(key) ?? null;
      }
      if (staging.deleted.has(key)) {
        return null;
      }
      const existing = await this.ctx.storage.get<Record<string, unknown>>(
        modelName,
        id
      );
      // Cache the miss too, so repeated actions on the same row in one packet
      // never re-hit storage.
      staging.rows.set(key, existing);
      return existing;
    };

    const stage = (
      modelName: string,
      id: string,
      row: Record<string, unknown>
    ): void => {
      const key = getModelKey(modelName, id);
      staging.rows.set(key, row);
      staging.deleted.delete(key);
      staging.writes.set(key, { data: row, modelName, type: "put" });
      ops.push({
        actionFields: Object.keys(action.data),
        clientTxId: action.clientTxId,
        data: row,
        id,
        modelName,
        type: "merge",
      });
    };

    return {
      delete: (modelName: string, id: string) => {
        const key = getModelKey(modelName, id);
        staging.rows.delete(key);
        staging.deleted.add(key);
        staging.writes.set(key, { id, modelName, type: "delete" });
        ops.push({
          clientTxId: action.clientTxId,
          id,
          modelName,
          type: "delete",
        });
        return Promise.resolve();
      },
      get: read,
      patch: async (
        modelName: string,
        id: string,
        changes: Record<string, unknown>
      ) => {
        const existing = await read(modelName, id);
        // An update carries only the changed fields. With no base row (a
        // partially loaded model that never fetched it, or one deleted
        // earlier in this packet) there is nothing to update: staging the
        // fields alone would persist and hydrate a stub missing every other
        // field. Deltas apply only to loaded instances; a later load fetches
        // the full row.
        if (!existing) {
          return;
        }
        stage(modelName, id, { ...existing, ...changes });
      },
      put: (modelName: string, id: string, data: Record<string, unknown>) => {
        const pk = this.ctx.registry.getPrimaryKey(modelName);
        stage(modelName, id, { ...data, [pk]: id });
        return Promise.resolve();
      },
    };
  }

  /**
   * Resolves every action in the packet against an in-memory staging area and
   * persists the collapsed result in one batch. `ops` still carries one entry
   * per action so identity-map echo suppression and ordering are unchanged.
   */
  private async collectDeferredDeltaOps(
    actions: SyncAction[],
    ops: DeferredMapOp[]
  ): Promise<void> {
    const staging: DeltaStaging = {
      deleted: new Set(),
      rows: new Map(),
      writes: new Map(),
    };

    for (const action of actions) {
      const target = this.createStagingDeltaTarget(staging, ops, action);
      await applyDeltas(
        { actions: [action], lastSyncId: action.id },
        target,
        this.ctx.registry,
        { mergeUpdates: true }
      );
    }

    if (staging.writes.size > 0) {
      await this.ctx.storage.writeBatch([...staging.writes.values()]);
    }
  }

  private async updateSyncMetadata(lastSyncId: SyncId): Promise<boolean> {
    const advanced = await this.ctx.cursor.advance(lastSyncId);
    if (advanced) {
      // Bound the sync-actions store: actions at or below the bootstrap floor
      // are superseded by the snapshot and never replayed.
      await this.ctx.storage.pruneSyncActions(this.ctx.cursor.firstSyncId);
    }
    return advanced;
  }

  /**
   * Confirms the packet's own transactions and completes those awaiting a
   * sync id at or below `upToSyncId` (the cursor this packet moves to, which
   * is persisted only after the identity-map batch). Completing them before
   * the cursor is persisted is safe: their rows are already durable.
   */
  private async finishOutboxProcessing(
    actions: SyncAction[],
    upToSyncId: SyncId
  ): Promise<Set<string>> {
    const outboxManager = this.ctx.getOutboxManager();
    const confirmedTxIds =
      (await outboxManager?.confirmFromActions(actions)) ?? new Set<string>();
    if (outboxManager) {
      await outboxManager.completeUpToSyncId(upToSyncId);
    }
    return confirmedTxIds;
  }

  private emitModelChangeEvents(
    actions: SyncAction[],
    ownClientTxIds: Set<string>
  ): void {
    // Deduplicate by modelName:modelId and skip local optimistic echoes only.
    // Cross-tab updates can share clientId and must still emit modelChange.
    const lastByKey = new Map<string, SyncAction>();
    for (const action of actions) {
      if (action.clientTxId && ownClientTxIds.has(action.clientTxId)) {
        continue;
      }
      const key = getModelKey(action.modelName, action.modelId);
      lastByKey.set(key, action);
    }

    for (const action of lastByKey.values()) {
      const eventAction = resolveModelChangeAction(action.action);
      if (!eventAction) {
        continue;
      }
      this.ctx.emitEvent?.({
        action: eventAction,
        modelId: action.modelId,
        modelName: action.modelName,
        type: "modelChange",
      });
    }
  }

  private async emitOutboxCount(): Promise<void> {
    if (!this.ctx.emitEvent) {
      return;
    }
    // oxlint-disable-next-line no-await-expression-member
    const pendingCount = (await this.getActiveOutboxTransactions()).length;
    this.ctx.emitEvent({ pendingCount, type: "outboxChange" });
  }

  private async rebasePendingTransactions(
    pending: Transaction[],
    actions: SyncAction[]
  ): Promise<void> {
    if (pending.length === 0) {
      return;
    }

    const rebaseOptions: RebaseOptions = {
      clientId: this.ctx.getClientId(),
      defaultResolution: this.ctx.options.rebaseStrategy ?? "server-wins",
      fieldLevelConflicts: this.ctx.options.fieldLevelConflicts ?? true,
    };

    const result = rebaseTransactions(pending, actions, rebaseOptions);

    for (const conflict of result.conflicts) {
      await this.handleConflict(conflict);
    }

    await this.updatePendingOriginals(result.pending, actions);
  }

  private async handleConflict(conflict: RebaseConflict): Promise<void> {
    const { localTransaction: tx } = conflict;
    const resolution =
      conflict.resolution === "manual" ? "server-wins" : conflict.resolution;
    const effect = resolveConflictEffect(conflict);

    if (effect.kind === "drop-local") {
      await this.discardPendingTransaction(tx.clientTxId);
      // Defer identity map rollback until the batch so it runs in the same
      // runInAction as the server merge.  Firing it here would delete the
      // item from the identity map and emit modelChange(delete) BEFORE the
      // deferred batch re-adds it, causing a visible flash of empty state.
      this.ctx.setDeferredConflictTxs([
        ...this.ctx.getDeferredConflictTxs(),
        tx,
      ]);
    } else if (effect.kind === "patch-original") {
      await this.withOriginalsLock(async () => {
        // `tx` was read before this packet; a rejection hand-off may have
        // moved a field into its original since. Fold into the stored one.
        const persisted = await this.readPersistedOriginals([tx]);
        if (!persisted.has(tx.clientTxId)) {
          return;
        }
        const fresh = resolveConflictEffect({
          ...conflict,
          localTransaction: {
            ...tx,
            original: persisted.get(tx.clientTxId),
          },
        });
        if (fresh.kind !== "patch-original") {
          return;
        }
        tx.original = fresh.original;
        await this.ctx.storage.updateOutboxTransaction(tx.clientTxId, {
          original: fresh.original,
        });
      });
    }

    this.ctx.emitEvent?.({
      conflictType: conflict.conflictType,
      modelId: tx.modelId,
      modelName: tx.modelName,
      resolution,
      type: "rebaseConflict",
    });
  }

  /**
   * Removes a pending transaction the server side-lined. Goes through the
   * outbox manager when one is attached so its in-memory echo-suppression set
   * forgets the id too; otherwise straight to storage.
   */
  private discardPendingTransaction(clientTxId: string): Promise<void> {
    const outboxManager = this.ctx.getOutboxManager();
    if (outboxManager) {
      return outboxManager.discardTransaction(clientTxId);
    }
    return this.ctx.storage.removeFromOutbox(clientTxId);
  }

  /** See `OutboxManager.withOriginalsLock`; no manager, no hand-off to race. */
  private withOriginalsLock<T>(operation: () => Promise<T>): Promise<T> {
    const outboxManager = this.ctx.getOutboxManager();
    return outboxManager
      ? outboxManager.withOriginalsLock(operation)
      : operation();
  }

  /** The stored `original` of each of `txs` still in the outbox. */
  private async readPersistedOriginals(
    txs: Transaction[]
  ): Promise<Map<string, Transaction["original"]>> {
    const wanted = new Set(txs.map((tx) => tx.clientTxId));
    const originals = new Map<string, Transaction["original"]>();
    for (const tx of await this.ctx.storage.getOutbox()) {
      if (wanted.has(tx.clientTxId)) {
        originals.set(tx.clientTxId, tx.original);
      }
    }
    return originals;
  }

  private async updatePendingOriginals(
    pending: Transaction[],
    actions: SyncAction[]
  ): Promise<void> {
    // Whether a transaction gets a patch depends on its payload, not its
    // original, so the snapshot read before this packet answers that.
    if (rebaseOriginals(pending, actions).length === 0) {
      return;
    }

    await this.withOriginalsLock(async () => {
      // `pending` was read before this packet. A rejection hand-off may have
      // moved a field into one of these originals since, and writing back a
      // patch of the old snapshot would put the replaced value back. Rebase
      // what is stored now, under the same lock the hand-off takes.
      const persisted = await this.readPersistedOriginals(pending);
      const current = pending
        .filter((tx) => persisted.has(tx.clientTxId))
        .map((tx) => ({ ...tx, original: persisted.get(tx.clientTxId) }));

      const txByClientTxId = new Map(pending.map((tx) => [tx.clientTxId, tx]));
      for (const patch of rebaseOriginals(current, actions)) {
        const tx = txByClientTxId.get(patch.clientTxId);
        if (tx) {
          tx.original = patch.original;
        }
        await this.ctx.storage.updateOutboxTransaction(patch.clientTxId, {
          original: patch.original,
        });
      }
    });
  }

  /**
   * Processes `"C"` (covering) actions, which grant the client coverage of a
   * partial index key.
   *
   * For a `partial` model the rows behind the key are not in the delta stream,
   * so recording coverage without fetching them would leave `loadByIndex`
   * reporting complete coverage over a set it never loaded — and never
   * self-healing. Those keys are deferred to `pendingCoverageLoads` and fetched
   * after the packet is applied: the fetch re-enters the state lock, which is
   * held for the duration of packet application and is not reentrant.
   *
   * Non-partial models have no lazy fetch, so their coverage is recorded here.
   */
  private async handleCoverageActions(actions: SyncAction[]): Promise<void> {
    for (const action of actions) {
      if (action.action !== "C") {
        continue;
      }
      const { indexedKey, keyValue } = action.data as Record<string, unknown>;
      if (typeof indexedKey !== "string" || typeof keyValue !== "string") {
        continue;
      }

      const isPartial =
        this.ctx.registry.getModelMetadata(action.modelName)?.loadStrategy ===
        "partial";

      if (isPartial && this.deps.loadCoverage) {
        this.pendingCoverageLoads.push({
          indexedKey,
          keyValue,
          modelName: action.modelName,
        });
        continue;
      }

      await this.ctx.storage.setPartialIndex(
        action.modelName,
        indexedKey,
        keyValue
      );
    }
  }

  /**
   * Fetches the rows for coverage keys collected during packet application.
   * Runs outside the state lock; failures are recorded but never abort the
   * packet, which has already been applied.
   */
  private async drainPendingCoverageLoads(): Promise<void> {
    if (this.pendingCoverageLoads.length === 0) {
      return;
    }
    const keys = this.pendingCoverageLoads.splice(0);
    const { loadCoverage } = this.deps;
    if (!loadCoverage) {
      return;
    }

    for (const key of keys) {
      try {
        await loadCoverage(key.modelName, key.indexedKey, key.keyValue);
      } catch (error) {
        if (this.ctx.isRunning()) {
          this.ctx.recordError(error);
        }
      }
    }
  }
}
