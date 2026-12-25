# @stratasync/core

## 2.6.2

## 2.6.1

### Patch Changes

- 052c640: Close gaps in how clients recover from an action they predate:
  
  - A group change wins over an unsupported action in the same packet. `parseDeltaPacket` (and with it the GraphQL transport's WebSocket and HTTP catch-up paths) used to fail the whole packet on the unknown action, so the client never saw the group change beside it: no quarantine, and rows the user may have lost access to stayed visible until a backed-off re-bootstrap. A packet that holds a group change (`G` or `S`) and no malformed action now decodes without the unsupported actions. The client then hides cached rows and re-bootstraps at once, and the snapshot carries the unknown actions' effect as rows. The Swift and Kotlin SDKs apply the same rule.
  - Swift: a failed unsupported-action re-bootstrap is retried on the same backoff (5 s, doubling to 5 min). Before, the client sat in `.error` with its stream closed and stayed stale. A second sighting of an unknown action while that re-bootstrap is running (on the live stream and on catch-up, say) no longer counts as a second strike.
  - Kotlin: a failed unsupported-action re-bootstrap is retried on the backoff instead of stopping the engine, and a group change no longer resets the backoff. Only `stop()` or ten quiet minutes reset it.
  - Kotlin: a group-change re-bootstrap that fails (on the network, say) is retried after 5 s, as the TypeScript and Swift clients do, with cached rows still hidden. Before, it stopped the engine for good. `stop()` cancels the pending retry; the quarantine stays durable, so the next `start` still owes the re-bootstrap. An authentication failure still stops the engine.
  - Conformance: new scenarios `group-change-beside-unsupported-action-quarantines`, `unsupported-action-at-or-below-cursor-is-stale` and `unsupported-action-retries-a-failed-rebootstrap`, and `parseDeltaPacket` vectors for a group change beside an unsupported action. Scenario actions may now be `G` or `S`.
- 604be8f: Bring the native SDKs' unsupported-action handling in line with the TypeScript client:
  
  - Kotlin: an engine stopped by an error now forgets the unsupported-action backoff, as `stop()` does. Before, an app that called `start()` again after an error (without `stop()`) found its first unknown action waiting on a backoff left over from the failed run. The TypeScript client only begins a new run after `reset()`, which clears the backoff. A group change still keeps it.
  - Kotlin: when a packet carries no `lastSyncId`, the watermark derived for it no longer counts an unknown action the decoder set aside. `Wire.packet`, `parseDeltaPacket` and the Swift decoder already derived it from the decoded actions only.
  - Swift: the unknown action that triggers a re-bootstrap now counts as seen, like any seen while one is owed. A snapshot that started before that action and lands below it re-bootstraps again (on the backoff) instead of leaving the cursor below the action. A failed re-bootstrap's retry carries it too.
  - Conformance: a `parseDeltaPacket` vector pins that a dropped unsupported action does not count toward a derived watermark.
  - CI now builds the Lean models in `verification/lean` and fails on any `sorry`.
- ec3a579: Swift unsupported-action re-bootstrap fixes:
  
  - A `start()` that failed after scheduling an unsupported-action re-bootstrap left the task's handle set (the task exited because the client was no longer running), and could leave a begun re-bootstrap marked as owed. The next `start()` then met the action again but never re-bootstrapped, so the cursor stayed below it until `stop()`. A failed start now cancels that re-bootstrap and hands it to the next `start()`, which runs it if the cursor is still below the action. The backoff strikes are kept.
  - A re-bootstrap whose backoff wait ends after another bootstrap (a cursor-too-old or group-change one) has already moved the cursor to or past the unknown action is skipped, rather than fetching the same snapshot again.
  - Docs: the Kotlin README, the Swift README and the sync-protocol page say that restarting after an error is the host's job, including the backoff between attempts.
  - CI pins elan to a tagged release and checks the Lean models with `#print axioms` (only `propext`, `Classical.choice` and `Quot.sound` are allowed) in place of a word search of the sources.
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

## 2.6.0

## 2.5.7

## 2.5.6

## 2.5.5

## 2.5.4

## 2.5.3

### Patch Changes

- f20df29: Fix sync races and ordering bugs found by formally modelling the engine in Lean: outbox delivery order and double sends after reconnect, stale runs mutating a restarted client, a late socket close event tearing down its replacement, rollback to stale originals, undo of archive state, own-echo divergence and spurious conflicts, and server publishing out of commit order.
  
  A second round fixes: live cursor/identity-map lag after a failed packet, stale continuations across runs, stub rows from updates/archives of unloaded rows, stale rollback originals under IndexedDB, ghost rows on rollback, outbox replay order under clock skew, in-flight transactions reported as rejected, state-lock overlap across reset, stranded WebSocket subscriptions after a failed connect, cross-process publish order on the server, stale cursors after retention empties sync_actions, and composite keyset pagination with NULL fields.

## 2.5.2

## 2.5.1

## 2.5.0

### Minor Changes

- ff1c7b6: Make a sync run reproducible. `SyncRuntime` collects the three ambient sources the engine used to read directly — `Date.now()`, `setTimeout`, and `crypto.randomUUID` — behind one injectable interface, defaulting to `systemRuntime`. Pass `runtime` (and optionally `clientId`) to `createSyncClient` and every clock read, timer, and generated id in the orchestrator, outbox, cursor, bootstrap runner and delta pipeline comes from it.
  
  This is what a conformance driver needs: with a fake runtime, only the scenario's `advanceClock` moves time and ids come from a seeded sequence, so a run is byte-identical each time. `packages/client/src/conformance/` ships that driver, speaking the stdin/stdout protocol in the corpus README, and eleven scenarios now run through it.
  
  Skipping the catch-up delta fetch straight after a full bootstrap is the one behaviour change: the snapshot leaves the cursor at the server's `lastSyncId` and the subscription opens from that same id, and `TransportAdapter.subscribe` is contractually required to replay everything after it, so that fetch was a guaranteed-empty round trip on the coldest start path.
- e173dc3: Make the model schema a readable artifact. `serializeModelSnapshot` turns a `ModelRegistrySnapshot` into a canonical JSON document — sorted keys, no undefined, no functions — carrying a `snapshotVersion` envelope, so a non-TypeScript port can read, diff and pin the schema instead of inferring it from hashing code.
  
  Canonicalization moved out of `hash.ts` into `schema/snapshot.ts` and is now shared, so the document and the hash cannot drift. `computeSchemaHash` is unchanged byte-for-byte: it hashes only the document's `models` projection, and `snapshotVersion` is deliberately outside that projection so versioning the document does not re-bootstrap every client. The projection is pinned by a new `compute-schema-hash` conformance vector.

### Patch Changes

- 96295f4: Reject an unrepresentable epoch at the mutation boundary, and write down the two decoder asymmetries the conformance vectors uncovered.
  
  `parseTemporalInput` accepted any finite epoch, so a value past ±8.64e15 ms produced a JavaScript Invalid Date — no throw, no null — that flowed straight into an insert payload. The bound now sits on `toInstantDateOrNull` / `toDateOnlyDateOrNull`, which only the ingress path uses; egress still passes a stored epoch through unchanged, because nulling one there would clear the field on every client instead of rejecting one write.
  
  No behaviour change beyond that. `SyncActionType` and the protocol docs now state that `"C"`, `"G"` and `"S"` are part of the accepted set, and `parseSyncAction` and `parseSyncActionOutput` each name the other and say why one is lenient and one is strict.

## 2.4.1

## 2.4.0

## 2.3.1

## 2.3.0

## 2.2.0

## 2.1.1

### Patch Changes

- 94993d2: Persist direct model assignments through the client outbox, retain newer
  unsaved edits across overlapping saves, server reconciliation, and rejection,
  emit generic mutation rejection events, and restore pending optimistic state
  on warm startup.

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

## 2.0.0

## 1.1.0

## 1.0.0

### Major Changes

- 4c4fc35: Release 1.0.

  The ten packages move together, as they always have: `fixed` in the changesets
  config means a consumer never has to work out which combination of versions belongs
  together.

  No API changes ship in this release. The version number is the change. The 0.x line
  did move the API, most visibly in 0.4.0 when `SyncClientOptions.yjsTransport` was
  removed, and 0.x gave no way to say so that a consumer's version range would
  respect. 1.0 is the commitment that a break now costs a major, and that a minor is
  safe to take.

## 0.6.0

## 0.5.1

### Patch Changes

- e261dcb: Point `repository`, `bugs`, and `homepage` at `github.com/mblode/stratasync`. The repo moved out of the `stratasync` org, and package metadata is frozen at publish time, so the Repository link on npm kept pointing at the old path. The npm scope is unchanged.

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

## 0.4.0

### Minor Changes

- f61c751: Client decomposition follow-up (wire protocol unchanged).

  - The sync orchestrator is split into focused modules (`sync/delta-pipeline`, `sync/bootstrap-runner`, `sync/sync-groups`, plus shared pending-hydration/context); the orchestrator file drops from ~1630 to ~520 LOC and is now lifecycle + wiring. All replay-barrier, deferred-rollback, echo-suppression, cursor-monotonic, and group-change invariants are preserved (the 43-test sync-engine suite is unchanged).
  - `client.ts` is decomposed into a `MutationCoordinator` (table-driven mutations, no more self-reference hack), `LazyLoader`, and `materializer`; the facade drops from ~1300 to ~810 LOC.
  - **Breaking:** the client no longer imports `@stratasync/y-doc` at runtime. `SyncClientOptions.yjsTransport` is removed; pass `yjs?: { documentManager, presenceManager }` (or a `({ clientId, connId }) => managers` factory) instead. Wire the presence transport before the document transport to preserve replay ordering.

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

## 0.2.5

### Patch Changes

- a18b3c8: Fix sync cursor advancement, own-echo rebase handling, Yjs initial content and presence cleanup, React stale query/client state, authenticated bootstrap retry, delta pagination guards, and IndexedDB empty batch handling.

## 0.2.4

### Patch Changes

- da88949: Align partial bootstrap and client hydration with Linear-style sync engine semantics.

## 0.2.3

### Patch Changes

- 3f7626e: Bug fixes and improvements across all packages

## 0.2.2

### Patch Changes

- 7e2a573: stratasync

## 0.2.1

### Patch Changes

- Initial patch release
