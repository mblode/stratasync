# @stratasync/transport-graphql

## 2.6.2

### Patch Changes

- Updated dependencies [5ac154c]
  - @stratasync/client@2.6.2
  - @stratasync/core@2.6.2
  - @stratasync/y-doc@2.6.2

## 2.6.1

### Patch Changes

- 052c640: Close gaps in how clients recover from an action they predate:
  
  - A group change wins over an unsupported action in the same packet. `parseDeltaPacket` (and with it the GraphQL transport's WebSocket and HTTP catch-up paths) used to fail the whole packet on the unknown action, so the client never saw the group change beside it: no quarantine, and rows the user may have lost access to stayed visible until a backed-off re-bootstrap. A packet that holds a group change (`G` or `S`) and no malformed action now decodes without the unsupported actions. The client then hides cached rows and re-bootstraps at once, and the snapshot carries the unknown actions' effect as rows. The Swift and Kotlin SDKs apply the same rule.
  - Swift: a failed unsupported-action re-bootstrap is retried on the same backoff (5 s, doubling to 5 min). Before, the client sat in `.error` with its stream closed and stayed stale. A second sighting of an unknown action while that re-bootstrap is running (on the live stream and on catch-up, say) no longer counts as a second strike.
  - Kotlin: a failed unsupported-action re-bootstrap is retried on the backoff instead of stopping the engine, and a group change no longer resets the backoff. Only `stop()` or ten quiet minutes reset it.
  - Kotlin: a group-change re-bootstrap that fails (on the network, say) is retried after 5 s, as the TypeScript and Swift clients do, with cached rows still hidden. Before, it stopped the engine for good. `stop()` cancels the pending retry; the quarantine stays durable, so the next `start` still owes the re-bootstrap. An authentication failure still stops the engine.
  - Conformance: new scenarios `group-change-beside-unsupported-action-quarantines`, `unsupported-action-at-or-below-cursor-is-stale` and `unsupported-action-retries-a-failed-rebootstrap`, and `parseDeltaPacket` vectors for a group change beside an unsupported action. Scenario actions may now be `G` or `S`.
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
- Updated dependencies [0851097]
- Updated dependencies [052c640]
- Updated dependencies [604be8f]
- Updated dependencies [ec3a579]
- Updated dependencies [10159a7]
- Updated dependencies [3797d40]
- Updated dependencies [3920652]
  - @stratasync/client@2.6.1
  - @stratasync/core@2.6.1
  - @stratasync/y-doc@2.6.1

## 2.6.0

### Patch Changes

- @stratasync/client@2.6.0
  - @stratasync/core@2.6.0
  - @stratasync/y-doc@2.6.0

## 2.5.7

### Patch Changes

- Updated dependencies [b9441c1]
  - @stratasync/client@2.5.7
  - @stratasync/core@2.5.7
  - @stratasync/y-doc@2.5.7

## 2.5.6

### Patch Changes

- @stratasync/client@2.5.6
  - @stratasync/core@2.5.6
  - @stratasync/y-doc@2.5.6

## 2.5.5

### Patch Changes

- Updated dependencies [a2d9d90]
  - @stratasync/client@2.5.5
  - @stratasync/core@2.5.5
  - @stratasync/y-doc@2.5.5

## 2.5.4

### Patch Changes

- Updated dependencies [f47f603]
- Updated dependencies [42d7094]
- Updated dependencies [c9ef2a1]
- Updated dependencies [93d1653]
  - @stratasync/client@2.5.4
  - @stratasync/core@2.5.4
  - @stratasync/y-doc@2.5.4

## 2.5.3

### Patch Changes

- f20df29: Fix sync races and ordering bugs found by formally modelling the engine in Lean: outbox delivery order and double sends after reconnect, stale runs mutating a restarted client, a late socket close event tearing down its replacement, rollback to stale originals, undo of archive state, own-echo divergence and spurious conflicts, and server publishing out of commit order.
  
  A second round fixes: live cursor/identity-map lag after a failed packet, stale continuations across runs, stub rows from updates/archives of unloaded rows, stale rollback originals under IndexedDB, ghost rows on rollback, outbox replay order under clock skew, in-flight transactions reported as rejected, state-lock overlap across reset, stranded WebSocket subscriptions after a failed connect, cross-process publish order on the server, stale cursors after retention empties sync_actions, and composite keyset pagination with NULL fields.
- Updated dependencies [f20df29]
  - @stratasync/core@2.5.3
  - @stratasync/client@2.5.3
  - @stratasync/y-doc@2.5.3

## 2.5.2

### Patch Changes

- Updated dependencies [45f3736]
  - @stratasync/client@2.5.2
  - @stratasync/core@2.5.2
  - @stratasync/y-doc@2.5.2

## 2.5.1

### Patch Changes

- @stratasync/client@2.5.1
  - @stratasync/core@2.5.1
  - @stratasync/y-doc@2.5.1

## 2.5.0

### Patch Changes

- Updated dependencies [96295f4]
- Updated dependencies [ff1c7b6]
- Updated dependencies [e173dc3]
  - @stratasync/core@2.5.0
  - @stratasync/client@2.5.0
  - @stratasync/y-doc@2.5.0

## 2.4.1

### Patch Changes

- b563cd7: Require `@stratasync/y-doc` 2.4.0 or newer, which is the first version with the `./types` subpath the transport imports.
  
  2.4.0 of the transport declared y-doc as `*`, so a consumer whose lockfile already held an older y-doc kept it and the build failed with `"./types" is not exported`. Done Bear hit exactly this on upgrade. The range now states the floor, and changesets will keep it moving with the fixed group.
- @stratasync/client@2.4.1
  - @stratasync/core@2.4.1
  - @stratasync/y-doc@2.4.1

## 2.4.0

### Minor Changes

- 19c487b: Stop requiring options that have a sensible default, and validate the rest at the boundary.
  
  `createSyncClient` now defaults `reactivity` to core's `noopReactivityAdapter`, so a non-reactive host no longer has to pass an adapter to say "no reactivity". `createGraphQLTransport` now takes `endpoint` as optional: it is only read when `mutationBuilder` is set, because without one `mutate()` posts to `<syncEndpoint>/mutate` over REST. Both quickstarts carried an `/api/graphql` placeholder that pointed at nothing purely to satisfy the old required field.
  
  Both factories now reject bad configuration where it is written rather than at first use. `createSyncClient` checks `storage` and `transport`; `createGraphQLTransport` checks `syncEndpoint`, `wsEndpoint`, `auth`, and `endpoint` when a `mutationBuilder` makes mutations GraphQL. Each message names the option and shows a value that works, replacing failures that surfaced later as a fetch to `undefined/sync/bootstrap` or an immediate WebSocket error.
  
  Both changes are backward compatible: existing configuration keeps working unchanged.
- 5f2a2b8: Fix subpath type resolution, stop pulling yjs into every consumer, and say which record a failed mutation meant.
  
  `@stratasync/next/client`, `@stratasync/next/server` and `@stratasync/server/fastify` failed type resolution on `moduleResolution: node`, which never reads `exports`. All three now ship `typesVersions`, so `attw` reports node10 green across every entry point.
  
  `@stratasync/y-doc` gains a `./types` subpath. `@stratasync/transport-graphql` imported four message type guards from the package root, and that root re-exports `YjsDocumentManager`, so every consumer of the transport loaded yjs to get them, including apps with no collaborative text. The guards live in a module that imports nothing, and the transport now takes them from there.
  
  Server errors name the record they mean. `Invalid mutation: record not found` now carries `(update <id>)` or the model and id, following the shape `model-registry.ts` already used for the same message, so a failure inside a batch says which row it was. Temporal field errors name the expected and received type rather than the received value, which keeps user-supplied field data out of logs and responses.
  
  `SyncServer.registerRoutes` takes a `FastifyInstance` instead of `unknown`. `SyncServerConfig.db` stays `unknown` on purpose, now with the reason recorded: a real Drizzle client does not satisfy the structural `SyncDb` interface, because `insert().values().returning()` resolves to `unknown[]` there against `Record<string, unknown>[]` here, so narrowing the field fails to compile for every real consumer.
  
  If you match on error message text, the `record not found` message now has a parenthetical suffix. It already varied this way from one of the three throw sites.

### Patch Changes

- Updated dependencies [19c487b]
- Updated dependencies [5f2a2b8]
  - @stratasync/client@2.4.0
  - @stratasync/y-doc@2.4.0
  - @stratasync/core@2.4.0

## 2.3.1

### Patch Changes

- Updated dependencies [bc19346]
  - @stratasync/client@2.3.1
  - @stratasync/core@2.3.1
  - @stratasync/y-doc@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [0f82e5f]
  - @stratasync/client@2.3.0
  - @stratasync/core@2.3.0
  - @stratasync/y-doc@2.3.0

## 2.2.0

### Patch Changes

- @stratasync/client@2.2.0
  - @stratasync/core@2.2.0
  - @stratasync/y-doc@2.2.0

## 2.1.1

### Patch Changes

- Updated dependencies [94993d2]
  - @stratasync/client@2.1.1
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
  - @stratasync/client@2.1.0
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

- Updated dependencies [b8ccaf8]
  - @stratasync/client@2.0.0
  - @stratasync/core@2.0.0
  - @stratasync/y-doc@2.0.0

## 1.1.0

### Minor Changes

- 6a790bf: Gate group membership control frames on a client-declared capability, and handle them in the web client.

  The server now only sends `group_joined` / `group_left` to a connection whose `subscribe` frame declared the `group-membership` capability. This is a compatibility requirement, not politeness: a client that predates these frames may treat an unrecognized frame as a protocol error and drop the connection, so emitting one unconditionally would churn already-installed clients that cannot be upgraded. Only the outbound frame is gated — the membership change is still applied to the session's delta scope, so a removed member stops receiving that group's live edits regardless of what their client can parse.

  `@stratasync/transport-graphql` declares the capability, parses both frames, and exposes them via `onGroupMembershipChange`. `@stratasync/client` routes them into the existing `SyncGroupManager`, which already partial-bootstraps added groups and drops removed ones — so a newly shared group is loaded immediately rather than waiting for the next bootstrap, and an unshared group's rows are dropped rather than lingering.

  `TransportAdapter.onGroupMembershipChange` is optional, so transports that predate this keep type-checking and simply converge on the next bootstrap.

### Patch Changes

- Updated dependencies [6a790bf]
  - @stratasync/client@1.1.0
  - @stratasync/core@1.1.0
  - @stratasync/y-doc@1.1.0

## 1.0.0

### Patch Changes

- Updated dependencies [4c4fc35]
  - @stratasync/core@1.0.0
  - @stratasync/client@1.0.0
  - @stratasync/y-doc@1.0.0

## 0.6.0

### Patch Changes

- Updated dependencies [d10cce1]
  - @stratasync/client@0.6.0
  - @stratasync/core@0.6.0
  - @stratasync/y-doc@0.6.0

## 0.5.1

### Patch Changes

- e261dcb: Point `repository`, `bugs`, and `homepage` at `github.com/mblode/stratasync`. The repo moved out of the `stratasync` org, and package metadata is frozen at publish time, so the Repository link on npm kept pointing at the old path. The npm scope is unchanged.
- Updated dependencies [e261dcb]
  - @stratasync/core@0.5.1
  - @stratasync/client@0.5.1
  - @stratasync/y-doc@0.5.1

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
  - @stratasync/client@0.5.0
  - @stratasync/core@0.5.0
  - @stratasync/y-doc@0.5.0

## 0.4.0

### Minor Changes

- f61c751: Client decomposition follow-up (wire protocol unchanged).

  - The sync orchestrator is split into focused modules (`sync/delta-pipeline`, `sync/bootstrap-runner`, `sync/sync-groups`, plus shared pending-hydration/context); the orchestrator file drops from ~1630 to ~520 LOC and is now lifecycle + wiring. All replay-barrier, deferred-rollback, echo-suppression, cursor-monotonic, and group-change invariants are preserved (the 43-test sync-engine suite is unchanged).
  - `client.ts` is decomposed into a `MutationCoordinator` (table-driven mutations, no more self-reference hack), `LazyLoader`, and `materializer`; the facade drops from ~1300 to ~810 LOC.
  - **Breaking:** the client no longer imports `@stratasync/y-doc` at runtime. `SyncClientOptions.yjsTransport` is removed; pass `yjs?: { documentManager, presenceManager }` (or a `({ clientId, connId }) => managers` factory) instead. Wire the presence transport before the document transport to preserve replay ordering.

### Patch Changes

- Updated dependencies [f61c751]
  - @stratasync/core@0.4.0
  - @stratasync/client@0.4.0
  - @stratasync/y-doc@0.4.0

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
  - @stratasync/client@0.3.0
  - @stratasync/y-doc@0.3.0

## 0.2.5

### Patch Changes

- a18b3c8: Fix sync cursor advancement, own-echo rebase handling, Yjs initial content and presence cleanup, React stale query/client state, authenticated bootstrap retry, delta pagination guards, and IndexedDB empty batch handling.
- Updated dependencies [a18b3c8]
  - @stratasync/core@0.2.5
  - @stratasync/y-doc@0.2.4

## 0.2.4

### Patch Changes

- da88949: Align partial bootstrap and client hydration with Linear-style sync engine semantics.
- Updated dependencies [da88949]
  - @stratasync/client@0.2.4
  - @stratasync/core@0.2.4

## 0.2.3

### Patch Changes

- 3f7626e: Bug fixes and improvements across all packages
- Updated dependencies [3f7626e]
  - @stratasync/core@0.2.3
  - @stratasync/client@0.2.3
  - @stratasync/y-doc@0.2.3

## 0.2.2

### Patch Changes

- 7e2a573: stratasync
- Updated dependencies [7e2a573]
  - @stratasync/client@0.2.2
  - @stratasync/core@0.2.2
  - @stratasync/y-doc@0.2.2

## 0.2.1

### Patch Changes

- Initial patch release
- Updated dependencies
  - @stratasync/core@0.2.1
  - @stratasync/client@0.2.1
  - @stratasync/y-doc@0.2.1
