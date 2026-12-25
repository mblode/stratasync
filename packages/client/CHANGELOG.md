# @stratasync/client

## 2.6.2

### Patch Changes

- 5ac154c: Don't send a row twice when an outbox replay reads it before its storage write returns.
- @stratasync/core@2.6.2
  - @stratasync/y-doc@2.6.2

## 2.6.1

### Patch Changes

- 0851097: Fix three ways a client could stop matching the server:
  
  - A write whose send failed at the transport while the socket stayed up now retries on its own, with backoff from 1 to 30 seconds. Before, it waited for the next write, reconnect or restart.
  - When the server rejects a write, the rollback no longer reverts a field that a later pending write to the same row has since set. That later write takes over the original value, so rolling it back still restores what the server holds.
  - A failed outbox replay during reconnect no longer stops the delta stream from reopening. Before, the client missed every later server change until the connection changed again.
- 10159a7: Fix four ways a client could lose or stall on server changes:
  
  - A delta packet holding an action type this client predates was dropped by the WebSocket transport, and the next packet moved the cursor past it, so its changes were lost for good. The parser now raises `UnsupportedSyncActionError` (`code: "UNSUPPORTED_SYNC_ACTION"`) for a well-formed action it cannot apply, the transport fails the stream on it, and the client applies none of the packet, keeps its cursor, reports a `syncError` naming the action, and re-bootstraps. Further re-bootstraps back off (see the time-based backoff below).
  - The outbox reset its retry backoff whenever the server answered, even when the answer left a transaction out, so that transaction was retried every second forever. The backoff now resets only when every transaction in the batch got a result.
  - A rebase of a pending write's `original` could overwrite the field a rejected earlier write had just handed it, so rejecting the later write restored a value the server never held. The hand-off and the rebase now read and write originals under one lock.
  - A failed outbox replay after a re-bootstrap stopped the delta stream from reopening. The error is now reported and the stream reopens.
- 3797d40: Tighten recovery from actions a client predates, and close a rejection race:
  
  - The re-bootstrap an unsupported action forces is rate-limited by time. The first runs at once; each further one waits 5 s, doubling to 5 min. Only ten minutes without an unsupported action reset the backoff. An ordinary packet applying in between no longer does, so a newer server that mixes unknown actions into ordinary writes cannot force one snapshot per action.
  - A rejected transaction now holds the outbox originals lock through its `failed` write, its rollback and its removal. A rebase can no longer patch the stored original of a transaction that is being rolled back from a stale copy, which left the client showing a value the server had overwritten.
  - The WebSocket transport ignores unsupported actions at or below the subscription's cursor, so a leftover frame no longer forces an extra re-bootstrap. Within a frame or packet, an unsupported action wins over a malformed one wherever each sits (`parseDeltaPacket` included).
  - Conformance: vectors now pin whether a throwing case is an unsupported action or malformed (`error`), and the `unsupported-action-rebootstraps` scenario pins the re-bootstrap and its backoff. The Swift and Kotlin SDKs implement the same contract instead of reconnecting forever or stopping with an error, and Kotlin skips deltas for unregistered models.
- 3920652: Keep a pending edit when another client changed different fields of the same row. Both writes stamp `updatedAt`, and rebase counted that as a shared field, so the pending edit was dropped as a conflict. Two edits to the same field still conflict. The Swift and Kotlin SDKs follow the same rule.
- Updated dependencies [052c640]
- Updated dependencies [604be8f]
- Updated dependencies [ec3a579]
- Updated dependencies [10159a7]
- Updated dependencies [3797d40]
- Updated dependencies [3920652]
  - @stratasync/core@2.6.1
  - @stratasync/y-doc@2.6.1

## 2.6.0

### Patch Changes

- @stratasync/core@2.6.0
  - @stratasync/y-doc@2.6.0

## 2.5.7

### Patch Changes

- b9441c1: Merge server-derived fields from a client's own optimistic echo. The echo was skipped whole, so fields the server set on that write (a revision bumped by a trigger, say) never reached the in-memory model until reload, and a later compare-and-set write sent a stale value.
- @stratasync/core@2.5.7
  - @stratasync/y-doc@2.5.7

## 2.5.6

### Patch Changes

- @stratasync/core@2.5.6
  - @stratasync/y-doc@2.5.6

## 2.5.5

### Patch Changes

- a2d9d90: Queue mutations during an active access reconciliation until its replacement snapshot commits. Keep failed reconciliations closed to writes and prevent queued mutations from crossing a client restart.
- @stratasync/core@2.5.5
  - @stratasync/y-doc@2.5.5

## 2.5.4

### Patch Changes

- f47f603: Keep the store visible and writable through a group change that only adds access. When a "G"/"S" reports every group the current snapshot was taken under plus at least one new one, the client re-bootstraps without clearing the identity maps or refusing mutations, downloads the snapshot outside the state lock, and commits it under the lock with pending changes replayed. The cursor is still held until the replacement lands. A change that removes a group, reports an unchanged set, or has an unknown set is treated as before.
- 42d7094: Emit `modelChange` for each pending outbox transaction that `start()` replays into the identity maps. The replay runs after the client reports "syncing", so a query that read on that transition missed rows created offline until something else changed, and a task created offline vanished on an offline reload.
- c9ef2a1: Close the current delta subscription before opening another. A stream whose packet failed to apply, or a live stream when HTTP catch-up asked for a re-bootstrap, was dropped without being closed, so the next subscribe hit `WebSocketManager supports only one active delta subscription`.
- 93d1653: Keep a group-change re-bootstrap's replacement snapshot visible when a reconnect catch-up overlaps it. A delta page read against the replaced snapshot is now dropped instead of re-running its group change (which cleared the identity maps and bootstrapped again), and the reconnect no longer reports "syncing" or reopens the stream from the old cursor while the re-bootstrap is in flight, so a UI that re-reads on that transition sees the new snapshot.
- @stratasync/core@2.5.4
  - @stratasync/y-doc@2.5.4

## 2.5.3

### Patch Changes

- f20df29: Fix sync races and ordering bugs found by formally modelling the engine in Lean: outbox delivery order and double sends after reconnect, stale runs mutating a restarted client, a late socket close event tearing down its replacement, rollback to stale originals, undo of archive state, own-echo divergence and spurious conflicts, and server publishing out of commit order.
  
  A second round fixes: live cursor/identity-map lag after a failed packet, stale continuations across runs, stub rows from updates/archives of unloaded rows, stale rollback originals under IndexedDB, ghost rows on rollback, outbox replay order under clock skew, in-flight transactions reported as rejected, state-lock overlap across reset, stranded WebSocket subscriptions after a failed connect, cross-process publish order on the server, stale cursors after retention empties sync_actions, and composite keyset pagination with NULL fields.
- Updated dependencies [f20df29]
  - @stratasync/core@2.5.3
  - @stratasync/y-doc@2.5.3

## 2.5.2

### Patch Changes

- 45f3736: Declare native SDK conformance coverage: Kotlin executes the eleven current engine scenarios and client wire vectors; Swift executes the same eleven scenarios alongside its existing resilience tests. Align the TypeScript driver exit status with the verdict protocol. Keep unsupported capabilities explicit.
- @stratasync/core@2.5.2
  - @stratasync/y-doc@2.5.2

## 2.5.1

### Patch Changes

- @stratasync/core@2.5.1
  - @stratasync/y-doc@2.5.1

## 2.5.0

### Minor Changes

- ff1c7b6: Make a sync run reproducible. `SyncRuntime` collects the three ambient sources the engine used to read directly — `Date.now()`, `setTimeout`, and `crypto.randomUUID` — behind one injectable interface, defaulting to `systemRuntime`. Pass `runtime` (and optionally `clientId`) to `createSyncClient` and every clock read, timer, and generated id in the orchestrator, outbox, cursor, bootstrap runner and delta pipeline comes from it.
  
  This is what a conformance driver needs: with a fake runtime, only the scenario's `advanceClock` moves time and ids come from a seeded sequence, so a run is byte-identical each time. `packages/client/src/conformance/` ships that driver, speaking the stdin/stdout protocol in the corpus README, and eleven scenarios now run through it.
  
  Skipping the catch-up delta fetch straight after a full bootstrap is the one behaviour change: the snapshot leaves the cursor at the server's `lastSyncId` and the subscription opens from that same id, and `TransportAdapter.subscribe` is contractually required to replay everything after it, so that fetch was a guaranteed-empty round trip on the coldest start path.

### Patch Changes

- Updated dependencies [96295f4]
- Updated dependencies [ff1c7b6]
- Updated dependencies [e173dc3]
  - @stratasync/core@2.5.0
  - @stratasync/y-doc@2.5.0

## 2.4.1

### Patch Changes

- @stratasync/core@2.4.1
  - @stratasync/y-doc@2.4.1

## 2.4.0

### Minor Changes

- 19c487b: Stop requiring options that have a sensible default, and validate the rest at the boundary.
  
  `createSyncClient` now defaults `reactivity` to core's `noopReactivityAdapter`, so a non-reactive host no longer has to pass an adapter to say "no reactivity". `createGraphQLTransport` now takes `endpoint` as optional: it is only read when `mutationBuilder` is set, because without one `mutate()` posts to `<syncEndpoint>/mutate` over REST. Both quickstarts carried an `/api/graphql` placeholder that pointed at nothing purely to satisfy the old required field.
  
  Both factories now reject bad configuration where it is written rather than at first use. `createSyncClient` checks `storage` and `transport`; `createGraphQLTransport` checks `syncEndpoint`, `wsEndpoint`, `auth`, and `endpoint` when a `mutationBuilder` makes mutations GraphQL. Each message names the option and shows a value that works, replacing failures that surfaced later as a fetch to `undefined/sync/bootstrap` or an immediate WebSocket error.
  
  Both changes are backward compatible: existing configuration keeps working unchanged.

### Patch Changes

- Updated dependencies [5f2a2b8]
  - @stratasync/y-doc@2.4.0
  - @stratasync/core@2.4.0

## 2.3.1

### Patch Changes

- bc19346: Prevent WebSocket cursors from advancing past missed durable group refreshes, force legacy clients to bootstrap when reconnect authorization rejects a stored group, and keep authoritative replacement quarantined until pending rollback state is durably sanitized. IndexedDB and localStorage now retain identity and privacy-reconciliation metadata with a preserved outbox while resetting ordinary snapshot state.
- @stratasync/core@2.3.1
  - @stratasync/y-doc@2.3.1

## 2.3.0

### Patch Changes

- 0f82e5f: Reauthorize protected WebSocket delivery against authoritative groups, force deployed clients to bootstrap after a stale missed group refresh, route audience-changing mutations from complete post-state, and quarantine optimistic rollback and mutation replay until privacy replacement succeeds.
- @stratasync/core@2.3.0
  - @stratasync/y-doc@2.3.0

## 2.2.0

### Patch Changes

- @stratasync/core@2.2.0
  - @stratasync/y-doc@2.2.0

## 2.1.1

### Patch Changes

- 94993d2: Persist direct model assignments through the client outbox, retain newer
  unsaved edits across overlapping saves, server reconciliation, and rejection,
  emit generic mutation rejection events, and restore pending optimistic state
  on warm startup.
- Updated dependencies [94993d2]
  - @stratasync/core@2.1.1
  - @stratasync/y-doc@2.1.1

## 2.1.0

### Minor Changes

- 5322c46: Correctness pass on the client sync path, plus package metadata that says what
  these packages are.
  
  Correctness fixes:
  
  - **core**: a property serializer that returns `null` is no longer overridden by
    the raw value (`?? value` treated a legitimate `null` as "no serializer");
    leaving the NDJSON reader early — a timeout, a parse error, or a consumer
    breaking out of `for await` — now cancels the underlying stream instead of
    holding the HTTP body open behind a released reader; undoing an update sends
    an explicit `null` for fields that had no value before the change, because
    JSON drops an `undefined` member and the undo silently left the new value in
    place.
  - **client**: a transaction the server does not report on is requeued rather
    than parked in `sent` until the next reconnect; `batchIndex` is seeded from
    the persisted outbox before the first transaction is stamped, so a fresh
    runtime cannot re-issue an index another tab already used; a cancelled
    partial bootstrap no longer records its sync groups as subscribed, which made
    the next start believe half-loaded groups were complete; a failed `start()`
    clears the running flag, so the next `start()` bootstraps instead of
    returning early; a scheduled resubscribe is cancelled on reset rather than
    firing into a later run and opening a second subscription; `stop()` and
    `clearAll()` share one teardown path and wait for an in-flight `start()` to
    observe the cancelled run before storage is closed or cleared; an update
    skips `undefined` members instead of diverging optimistic state from what the
    server was sent.
  - **client (behaviour change)**: a sync-group action (`"G"`/`"S"`) now holds the
    cursor and forces a full re-bootstrap, matching the Swift client, instead of
    diffing the group list. The diff could not converge: an unchanged list was a
    no-op, so a row that left the user's audience without their groups changing
    stayed cached; a removed group was evicted by the model's `groupKey` index,
    which finds nothing when rows carry a per-row group; and a partial bootstrap
    for a non-workspace group was scoped by a consumer's workspace filter and
    returned nothing. The re-bootstrap is latched in `StorageMeta.groupChangePending`
    until one completes, so stop/start and a failed attempt still owe it, and no
    packet is applied while it is owed so the action cannot be lost. There is no
    partial-bootstrap path for group changes any more.
  - **server**: a client whose cursor sits exactly one below the oldest retained
    sync action is no longer sent through a full bootstrap — the next action it
    needs is the earliest one kept.
  
  Metadata:
  
  - Every package now carries a `description`, `keywords`, `homepage`, `license`,
    `author`, `engines`, `sideEffects` and `publishConfig.provenance`, and ships
    `src` alongside `dist` so source maps resolve. `@stratasync/react` marks `yjs`
    as an optional peer dependency.

### Patch Changes

- 26bec74: Bump published-package dependencies from the Dependabot npm_and_yarn group. `@stratasync/server` now depends on `uuid` ^14.0.2 (used for deterministic composite IDs) and updates Fastify/`ws` test pins. The `@stratasync/next` Next.js peer range stays `^14 || ^15 || ^16`.
- Updated dependencies [26bec74]
- Updated dependencies [5322c46]
  - @stratasync/core@2.1.0
  - @stratasync/y-doc@2.1.0

## 2.0.0

### Major Changes

- b8ccaf8: Deliver group-membership changes as durable sync actions instead of out-of-band control frames.

  1.1.0 shipped `notifyGroupJoined` / `notifyGroupLeft`, which pushed `group_joined` / `group_left` frames over a second redis channel to whichever of a user's sockets happened to be open. That was lossy by construction: a user offline when a project was unshared never got the frame, and nothing else repaired it. A plain reconnect does not — the server re-resolves groups for the new session, but the client's own group list and cache are only rewritten by a bootstrap, which runs on first load or a stale cursor. So their cache kept serving rows from a group they had been removed from.

  `notifyGroupsChanged(userId)` replaces both. It writes a `"G"` sync action addressed to that user's own group carrying their full current group list, recomputed from the same sources `authorizeToken` uses, then publishes it. Being an ordinary action it carries a syncId and lives in `sync_actions`, so it is delivered by the live stream, replay, catch-up and bootstrap alike — including to a user who was offline at the time.

  `@stratasync/client` already understood these actions: `SyncGroupManager` partial-bootstraps added groups and drops removed ones. The engine simply never produced one. Clients that do not understand `"G"` ignore it, because the row-applying path skips actions whose model is not in the registry.

  **Breaking:**

  - `notifyGroupJoined(userId, groupId)` and `notifyGroupLeft(userId, groupId)` are replaced by `notifyGroupsChanged(userId)`. Call it after writing or revoking the membership; it recomputes the list itself.
  - The `sync:control` redis channel, the `group_joined` / `group_left` frames, the `group-membership` subscribe capability, and the `ControlFrame` exports are gone. No capability negotiation is needed now that the change travels in-band.
  - `TransportAdapter.onGroupMembershipChange` and `WebSocketManager.onGroupMembershipChange` are removed.
  - `insertCreatesGroup` now requires an explicit `groupType`; the registry throws at startup instead of defaulting to the model name. That value is written to a table the consumer owns, so the engine no longer guesses it.
  - A group opened by an insert is granted for the remainder of that mutate batch and committed as a membership row; it is no longer pushed back into the caller's `SyncUserContext` array. The next request picks it up through `authorizeToken`.

  Also: `groupKey` is now compiled into a `resolveGroup` at registry time, so group resolution has one code path rather than two, and a non-insert mutation loads its target row once instead of twice.

### Patch Changes

- @stratasync/core@2.0.0

## 1.1.0

### Minor Changes

- 6a790bf: Gate group membership control frames on a client-declared capability, and handle them in the web client.

  The server now only sends `group_joined` / `group_left` to a connection whose `subscribe` frame declared the `group-membership` capability. This is a compatibility requirement, not politeness: a client that predates these frames may treat an unrecognized frame as a protocol error and drop the connection, so emitting one unconditionally would churn already-installed clients that cannot be upgraded. Only the outbound frame is gated — the membership change is still applied to the session's delta scope, so a removed member stops receiving that group's live edits regardless of what their client can parse.

  `@stratasync/transport-graphql` declares the capability, parses both frames, and exposes them via `onGroupMembershipChange`. `@stratasync/client` routes them into the existing `SyncGroupManager`, which already partial-bootstraps added groups and drops removed ones — so a newly shared group is loaded immediately rather than waiting for the next bootstrap, and an unshared group's rows are dropped rather than lingering.

  `TransportAdapter.onGroupMembershipChange` is optional, so transports that predate this keep type-checking and simply converge on the next bootstrap.

### Patch Changes

- @stratasync/core@1.1.0

## 1.0.0

### Patch Changes

- Updated dependencies [4c4fc35]
  - @stratasync/core@1.0.0

## 0.6.0

### Minor Changes

- d10cce1: Land the boot state in one step instead of animating through it.

  A warm start emitted one reaction flush per row (5,000 rows meant 5,000 flushes),
  and a multi-page catch-up emitted one flush per page while writing roughly two
  IndexedDB transactions per action. Hydration is now batched, a delta packet
  resolves in memory and persists as a single `writeBatch`, and a paged backlog is
  merged into one packet. Measured in Chrome against real IndexedDB, catch-up over
  4,000 actions went from 928 ms to ~230 ms, and warm-start flushes from 5,000 to 1.

  `useQuery` now tracks which ids satisfy its predicate and skips the rescan when a
  change can't affect the result, instead of re-scanning and re-sorting the whole
  model on every change.

  New: `client.catchingUp`, the `catchUpChange` event, `isCatchingUp` on the React
  sync status, and `useSyncCatchingUp()`. Readiness is deliberately not gated on it —
  the client stays ready and renders cached data throughout, so it is for a quiet
  indicator.

  Fixes:

  - `instant` and `local` models are no longer LRU-evicted. `ensureModel` refuses to
    refetch them, so eviction silently shrank every query against a model past
    `identityMapMaxSize` (default 10,000) until the next bootstrap, and destroyed the
    only copy of `local` data.
  - Outbox transactions now carry a strictly increasing `batchIndex`. The field was
    already indexed and used as a replay-order tie-break, but never assigned, so
    transactions created in the same millisecond replayed in random `clientTxId`
    order — a create and its dependent update could invert after a reload.
  - A `"C"` (covering) sync action now fetches the rows behind the newly covered
    partial-index key before recording coverage. Recording it first left
    `loadByIndex` reporting a complete-but-empty set with no path to repair.

### Patch Changes

- @stratasync/core@0.6.0

## 0.5.1

### Patch Changes

- e261dcb: Point `repository`, `bugs`, and `homepage` at `github.com/mblode/stratasync`. The repo moved out of the `stratasync` org, and package metadata is frozen at publish time, so the Repository link on npm kept pointing at the old path. The npm scope is unchanged.
- Updated dependencies [e261dcb]
  - @stratasync/core@0.5.1

## 0.5.0

### Minor Changes

- 6c61060: Repo-wide correctness and simplification pass.

  Correctness fixes:

  - **core**: parse an `end` bootstrap line carrying `lastSyncId` as an end line
    (was misread as metadata); flush the NDJSON decoder at EOF so a trailing
    multi-byte character is not dropped; retry a rejected cached reference instead
    of replaying the rejection.
  - **server**: allocate sync-action ids in commit order via a per-table advisory
    lock, closing a gap where a late-committing lower id could be permanently
    dropped for live subscribers; **security** — reject group-keyed
    UPDATE/DELETE/ARCHIVE/UNARCHIVE whose group column is null (previously skipped
    authorization and broadcast the write to every tenant).
  - **client**: apply optimistic unarchive without destroying the class instance;
    complete transactions immediately when the mutate result carries no sync id
    (previously parked forever); emit a `modelChange` when the identity map evicts
    an entry so hooks re-render and Suspense re-hydrates.
  - **storage-local**: a single corrupted stored value no longer permanently
    bricks the adapter; writes surface quota errors as a typed `StorageQuotaError`.
  - **transport-graphql**: fail active subscriptions when reconnect retries are
    exhausted (iterators previously hung forever).
  - **react**: provider render is now side-effect free; `useQuery` resets its
    state when the model name changes.
  - **next**: bootstrap prefetch no longer produces an unhandled rejection when
    the stream rejects after the timeout wins.

  Behavioral / API changes:

  - `SyncDb` now requires an `execute()` method.
  - `SyncDao.getLastSyncId` removed (unused).
  - `CachedPromise` gains an optional `referenceId`; assigning a pending or empty
    cached reference now writes/clears the foreign key (previously a silent no-op).
  - `IdentityMap`/`IdentityMapRegistry` gain an optional `onEvict` callback.
  - Bootstrap `returnedModelsCount` now reflects rows in scope at the snapshot
    (informational; pre touched-filter).

  Also: y-doc clamps retry delay after jitter and extracts ProseMirror content
  helpers; mobx and server shed unreachable code paths.

### Patch Changes

- Updated dependencies [6c61060]
  - @stratasync/core@0.5.0

## 0.4.0

### Minor Changes

- f61c751: Client decomposition follow-up (wire protocol unchanged).

  - The sync orchestrator is split into focused modules (`sync/delta-pipeline`, `sync/bootstrap-runner`, `sync/sync-groups`, plus shared pending-hydration/context); the orchestrator file drops from ~1630 to ~520 LOC and is now lifecycle + wiring. All replay-barrier, deferred-rollback, echo-suppression, cursor-monotonic, and group-change invariants are preserved (the 43-test sync-engine suite is unchanged).
  - `client.ts` is decomposed into a `MutationCoordinator` (table-driven mutations, no more self-reference hack), `LazyLoader`, and `materializer`; the facade drops from ~1300 to ~810 LOC.
  - **Breaking:** the client no longer imports `@stratasync/y-doc` at runtime. `SyncClientOptions.yjsTransport` is removed; pass `yjs?: { documentManager, presenceManager }` (or a `({ clientId, connId }) => managers` factory) instead. Wire the presence transport before the document transport to preserve replay ordering.

### Patch Changes

- Updated dependencies [f61c751]
  - @stratasync/core@0.4.0

## 0.3.0

### Minor Changes

- a4e68fc: Gold-standard refactor. The on-the-wire protocol is unchanged — 0.2.x clients and servers interoperate with 0.3.0 — but several TypeScript APIs changed, so this is a breaking (minor, under 0.x) coordinated release.

  **Core**

  - New `@stratasync/core/protocol`: one source of truth for NDJSON/bootstrap/delta parsing (`readNdjsonLines`, `parseBootstrapLine`, `parseDeltaPacket`, `parseSyncAction`, `normalizeBootstrapMetadata`, `finalizeBootstrapMetadata`), replacing three drifted parser copies in transport-graphql and next.
  - `parseSyncId` moved here (strict string-only — sync IDs stay strings on the wire for precision safety).
  - Pure rebase helpers `rebaseOriginals` / `resolveConflictEffect` and the model `serializeModelRecord` / `deserializeModelRecord` codec moved out of the client into core.

  **Client**

  - `OutboxManager.confirmFromActions` now owns delta confirmation (fixes a slow `localClientTxIds` leak); orchestrator concurrency moved from hand-rolled promise-chain locks to `AsyncQueue`/`Gate` (errors surface instead of wedging sync); `SyncStateMachine` and `SyncCursor` extracted from the orchestrator.
  - O(1) identity-map LRU eviction (was O(n²)).
  - New `StorageQuotaError` and `StorageAdapter.pruneSyncActions(beforeSyncId)`; storage adapters surface quota errors and the orchestrator prunes the sync-actions store below the bootstrap floor. IndexedDB gains a `migrations` hook.

  **Server**

  - `sync-websocket` god-module split into `client-session` / `replay` / `messages` / `heartbeat` + a thin registration; fixes a delta-subscription leak when a socket closes mid-subscribe.
  - Shared `auth/authorize` removes the 3× token-verify / 2× group-resolution duplication; bootstrap cursor streaming unified behind `CursorStrategy`; delta pub/sub collapsed from five classes to `DeltaBus` + `RedisDeltaTransport`; internal `core/` (bigint `SyncId`, single `RawSyncActionRow`, guards, json, errors). The delta-factory exports were renamed; the documented server entry points are unchanged.

  **React / Next**

  - Removed the redundant combined `SyncContext` (kept the three split contexts), eliminating backlog-churn re-renders.
  - `seedStorageFromBootstrap` refuses to seed when the snapshot has no `schemaHash` unless `validateSchemaHash: false`.

  **Repo**

  - Unified tsconfigs, standardized package scripts, all suites on Vitest, root-only lint, and a changesets `fixed` group so the packages always release in lockstep.

### Patch Changes

- f0bfee6: Repo hygiene: standardized build/test/check-types scripts and tsconfigs across all packages, migrated the remaining `node:test` suites to Vitest, hoisted lint tooling to the root, and pinned all published packages into one coordinated release group. No runtime or API changes.
- Updated dependencies [a4e68fc]
- Updated dependencies [f0bfee6]
  - @stratasync/core@0.3.0
  - @stratasync/y-doc@0.3.0

## 0.2.4

### Patch Changes

- da88949: Align partial bootstrap and client hydration with Linear-style sync engine semantics.
- Updated dependencies [da88949]
  - @stratasync/core@0.2.4

## 0.2.3

### Patch Changes

- 3f7626e: Bug fixes and improvements across all packages
- Updated dependencies [3f7626e]
  - @stratasync/core@0.2.3
  - @stratasync/y-doc@0.2.3

## 0.2.2

### Patch Changes

- 7e2a573: stratasync
- Updated dependencies [7e2a573]
  - @stratasync/core@0.2.2
  - @stratasync/y-doc@0.2.2

## 0.2.1

### Patch Changes

- Initial patch release
- Updated dependencies
  - @stratasync/core@0.2.1
  - @stratasync/y-doc@0.2.1
