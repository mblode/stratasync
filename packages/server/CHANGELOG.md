# @stratasync/server

## 2.6.2

## 2.6.1

### Patch Changes

- 0851097: A resent transaction that races its original and loses on the model row's own unique key (an INSERT's primary key) now reports success with the original's sync id, instead of failing while the original committed.

## 2.6.0

### Minor Changes

- d22d71f: Add opt-in `shadowCompareRate` (0..1, default off) to `createSyncServer`: a sampled fraction of grouped catch-up reads also run the legacy single scan and log a warning when the returned ids differ. The returned result is never changed.

### Patch Changes

- 1a037b5: Page indexed batch loads by keyset instead of throwing above 50,000 rows, bound the live gap-fill loop (a far-behind session is told to re-bootstrap), and warn when a user's group count falls back to the single `sync_actions` scan.

## 2.5.7

## 2.5.6

### Patch Changes

- af2cefa: `GET /sync/deltas`, WebSocket replay pages and live gap fills now check the retention floor after reading each page instead of only before. A retention job pruning the oldest `sync_actions` while a client caught up could previously slip between the check and the read, so a cursor just below the cutoff silently skipped the pruned actions; those clients now get `BOOTSTRAP_REQUIRED`. Callers of `DeltaService` should call `isCursorStale` after `fetchDeltas`.
- af2cefa: Delta catch-up reads (`getSyncActions`, `getSyncActionsThrough`) for up to 32 distinct groups now run one `ORDER BY id LIMIT n` branch per group plus one for public rows, merged by id, instead of one primary-key scan filtered by `group_id IN (...)`. Results are unchanged. Add the recommended `sync_actions` indexes from the server README, `(group_id, id)` and `(id) WHERE group_id IS NULL`, for the faster plan; without the partial index, reads dominated by one dense group can be a few milliseconds slower.

## 2.5.5

### Patch Changes

- 426c023: `/sync/mutate` now waits for its delta publishes to settle before it responds. A client that sees the response can rely on the delta having gone out, over Redis to other processes too. The wait is capped at two seconds. Past that, the route logs a warning and responds, and clients read the delta from `sync_actions` on their next catch-up. A failed publish is still logged and does not change the response.

## 2.5.4

## 2.5.3

### Patch Changes

- f20df29: Fix sync races and ordering bugs found by formally modelling the engine in Lean: outbox delivery order and double sends after reconnect, stale runs mutating a restarted client, a late socket close event tearing down its replacement, rollback to stale originals, undo of archive state, own-echo divergence and spurious conflicts, and server publishing out of commit order.
  
  A second round fixes: live cursor/identity-map lag after a failed packet, stale continuations across runs, stub rows from updates/archives of unloaded rows, stale rollback originals under IndexedDB, ghost rows on rollback, outbox replay order under clock skew, in-flight transactions reported as rejected, state-lock overlap across reset, stranded WebSocket subscriptions after a failed connect, cross-process publish order on the server, stale cursors after retention empties sync_actions, and composite keyset pagination with NULL fields.

## 2.5.2

## 2.5.1

### Patch Changes

- a65002a: Emit a terminal bootstrap end marker with the actual streamed row count after all models finish successfully. This lets clients detect truncated snapshots before replacing local data or advancing their cursor. Deploy the server before enabling client enforcement.

## 2.5.0

### Patch Changes

- 96295f4: Reject an unrepresentable epoch at the mutation boundary, and write down the two decoder asymmetries the conformance vectors uncovered.
  
  `parseTemporalInput` accepted any finite epoch, so a value past ±8.64e15 ms produced a JavaScript Invalid Date — no throw, no null — that flowed straight into an insert payload. The bound now sits on `toInstantDateOrNull` / `toDateOnlyDateOrNull`, which only the ingress path uses; egress still passes a stored epoch through unchanged, because nulling one there would clear the field on every client instead of rejecting one write.
  
  No behaviour change beyond that. `SyncActionType` and the protocol docs now state that `"C"`, `"G"` and `"S"` are part of the accepted set, and `parseSyncAction` and `parseSyncActionOutput` each name the other and say why one is lenient and one is strict.

## 2.4.1

## 2.4.0

### Minor Changes

- 5f2a2b8: Fix subpath type resolution, stop pulling yjs into every consumer, and say which record a failed mutation meant.
  
  `@stratasync/next/client`, `@stratasync/next/server` and `@stratasync/server/fastify` failed type resolution on `moduleResolution: node`, which never reads `exports`. All three now ship `typesVersions`, so `attw` reports node10 green across every entry point.
  
  `@stratasync/y-doc` gains a `./types` subpath. `@stratasync/transport-graphql` imported four message type guards from the package root, and that root re-exports `YjsDocumentManager`, so every consumer of the transport loaded yjs to get them, including apps with no collaborative text. The guards live in a module that imports nothing, and the transport now takes them from there.
  
  Server errors name the record they mean. `Invalid mutation: record not found` now carries `(update <id>)` or the model and id, following the shape `model-registry.ts` already used for the same message, so a failure inside a batch says which row it was. Temporal field errors name the expected and received type rather than the received value, which keeps user-supplied field data out of logs and responses.
  
  `SyncServer.registerRoutes` takes a `FastifyInstance` instead of `unknown`. `SyncServerConfig.db` stays `unknown` on purpose, now with the reason recorded: a real Drizzle client does not satisfy the structural `SyncDb` interface, because `insert().values().returning()` resolves to `unknown[]` there against `Record<string, unknown>[]` here, so narrowing the field fails to compile for every real consumer.
  
  If you match on error message text, the `record not found` message now has a parenthetical suffix. It already varied this way from one of the three throw sites.

## 2.3.1

### Patch Changes

- bc19346: Prevent WebSocket cursors from advancing past missed durable group refreshes, force legacy clients to bootstrap when reconnect authorization rejects a stored group, and keep authoritative replacement quarantined until pending rollback state is durably sanitized. IndexedDB and localStorage now retain identity and privacy-reconciliation metadata with a preserved outbox while resetting ordinary snapshot state.

## 2.3.0

### Minor Changes

- 0f82e5f: Reauthorize protected WebSocket delivery against authoritative groups, force deployed clients to bootstrap after a stale missed group refresh, route audience-changing mutations from complete post-state, and quarantine optimistic rollback and mutation replay until privacy replacement succeeds.

## 2.2.0

### Minor Changes

- 81d9d65: Add Fastify-native bootstrap streams, principal-aware HTTP and WebSocket access policy, and transactional composite mutation hooks.

## 2.1.1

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

## 1.1.0

### Minor Changes

- 6a790bf: Gate group membership control frames on a client-declared capability, and handle them in the web client.

  The server now only sends `group_joined` / `group_left` to a connection whose `subscribe` frame declared the `group-membership` capability. This is a compatibility requirement, not politeness: a client that predates these frames may treat an unrecognized frame as a protocol error and drop the connection, so emitting one unconditionally would churn already-installed clients that cannot be upgraded. Only the outbound frame is gated — the membership change is still applied to the session's delta scope, so a removed member stops receiving that group's live edits regardless of what their client can parse.

  `@stratasync/transport-graphql` declares the capability, parses both frames, and exposes them via `onGroupMembershipChange`. `@stratasync/client` routes them into the existing `SyncGroupManager`, which already partial-bootstraps added groups and drops removed ones — so a newly shared group is loaded immediately rather than waiting for the next bootstrap, and an unshared group's rows are dropped rather than lingering.

  `TransportAdapter.onGroupMembershipChange` is optional, so transports that predate this keep type-checking and simply converge on the next bootstrap.

- 6a790bf: Add per-row group scoping so a model can own a delta group whose membership is the access boundary.

  - `resolveGroup`: an optional per-model hook that takes precedence over `groupKey`, letting a row's audience depend on the row. It receives the action, payload, existing row (non-inserts) and caller context, and returning `null` means ungrouped exactly as `groupKey: null` does.
  - `insertCreatesGroup` (with `groupType`): an INSERT whose resolved group is absent from the caller's groups grants the creator that membership in the same transaction instead of being denied. This makes a model whose group is its own id insertable at all; every other action is unchanged, and writing to a group you do not belong to is still denied.
  - `notifyGroupJoined` / `notifyGroupLeft` on the sync server: server-initiated `group_joined` / `group_left` control frames addressed to one user's live sessions, so a newly shared group is batch-loaded and a removed one is dropped rather than lingering. They travel over a new `sync:control` redis channel alongside the delta channel.

  All three are additive and optional: a consumer that sets none behaves exactly as before. Clients that do not handle the new frames still converge on their next bootstrap.

## 1.0.0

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

- da88949: Align partial bootstrap and client hydration with Linear-style sync engine semantics.

## 0.2.4

### Patch Changes

- c395205: Thread SyncUserContext through mutation lifecycle hooks (onBeforeInsert, onBeforeUpdate, onBeforeDelete) to enable permission checks and audit logging

## 0.2.3

### Patch Changes

- 3f7626e: Bug fixes and improvements across all packages

## 0.2.2

### Patch Changes

- 7e2a573: stratasync

## 0.2.1

### Patch Changes

- Initial patch release
