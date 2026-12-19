# StrataSync Swift

Canonical Apple-platform SDK source, extracted from Done Bear. The single authoritative SwiftPM manifest is at the **StrataSync repository root**; the public product/module remains `StrataSync`.

```sh
# Run from the repository root
npm run test:swift
npm run test:swift:consumer
```

The second command creates an isolated temporary Git repository/tag and resolves it from a clean Swift consumer. It verifies package layout independently of the current consumer pin.

The package-local suite covers storage, identity maps, outbox resilience, rebase, history, privacy reconciliation and account boundaries. Seven shared client wire-vector groups are asserted. All eleven current shared state-machine scenarios run through the actual engine with injected time, scheduling and transaction IDs. Shared scenario coverage is not full Swift/TypeScript feature parity.

## Re-bootstraps and access changes

Cached rows stay visible through every re-bootstrap the client has no revocation reason for: a schema-hash change, a cursor that is too old, or a group change that only adds groups. The replacement commits rows and metadata in one SQLite transaction, so a crash or failed fetch leaves the previous snapshot in place. Only a group change that removes a group, or whose old or new group set is unknown, quarantines: rows are hidden and a durable latch keeps them hidden across relaunches until the replacement commits. The old set is the `authoritativeGroups` the last bootstrap reported, not the host's requested groups. A snapshot bootstrapped before that field existed falls back to its stored `subscribedGroups`, which is the last server-reported set whenever the host requests no groups of its own. While a quarantine is active, `SyncEngine.isLocalDataReady` is false, so hosts can show a loading state rather than an empty one. Every snapshot bootstrap, the quarantine's replacement included, holds a `SyncRuntime.beginBackgroundActivity` request from fetch to commit (live: `ProcessInfo.performExpiringActivity`), so backgrounding the app mid-download does not discard it and leave the latch set for the next launch. The client cannot narrow a quarantine to the removed groups: bootstrap rows carry no group membership, so it hides every cached row and fails closed.

An action this build predates (a newer server) forces a re-bootstrap, rate-limited by a backoff that grows with each one. A failed `start()` keeps that backoff, so a host that calls `start()` again keeps backing off, and the next `start()` still runs any re-bootstrap the failed one had scheduled. `stop()` clears it. The engine does not retry a failed `start()` (`SyncEngine.start` throws and the state is `.error`): the host owns that restart, so wait between attempts, growing the wait on repeated failures, and especially if it calls `stop()` first, since that resets the engine's own backoff.

`SyncEngine.onEvent` reports `bootstrapStarted`, `bootstrapFinished` (with duration and row count), `bootstrapFailed`, `quarantineEntered`, `quarantineCleared` and `localHydration` alongside the existing `SyncClientEvent` cases. Switch over them with a `default` branch, because new cases may be added.

Tests bundle a byte-exact resource copy of `packages/conformance/corpus`. `npm run native:corpus:check` compares it with canonical source, including file inventory. Refresh with `npm run native:corpus:sync`; never hand-edit that copy.

## Staged local hydration

A large local store takes a while to load into memory, and nothing shows until it has. A host can name a smaller first pass, such as open tasks and their projects, so those rows show while the rest loads:

```swift
engine.firstPass = SyncFirstPass([
    "Workspace": .all,
    "Project": .whereNull(["archivedAt"]),
    "Task": .whereNull(["completedAt", "archivedAt"]),
])
```

Set it before `resetForAccount`. The engine loads the listed rows, replays pending outbox work on them, and sets `isFirstPassReady`. Then it loads the whole store and replays the outbox again before it sets `isLocalDataReady`. Models the first pass leaves out stay empty until then. `onEvent` reports `localHydration` with outcome `firstPass` after the first pass and `storage` after the full load.

- `isLocalDataReady` keeps its meaning. It still gates writes and the transport. Writes made between the two passes throw `SyncEngineError.localDataLoading`, so render from `isFirstPassReady` and keep editing behind `isLocalDataReady`.
- `.whereNull` matches rows whose listed top-level fields are missing or null. `SQLiteStorage` filters in SQL with `json_extract`. Other adapters get a default that loads every row and filters in memory. A storage wrapper should forward `getAll(modelName:whereNull:)` to the adapter it wraps, or it falls back to that default.
- An account switch or reset during the full load cancels it and leaves no rows from the earlier account in memory.
- A quarantined store hydrates nothing, as before, and sets neither flag.
- With `firstPass` nil, hydration is a single pass, as before.

On a Linux release build with 6,000 tasks, the first rows showed after 23 ms against 218 ms for a single pass. `isLocalDataReady` arrived at about the same time either way.

## Done Bear consumer

Done Bear consumes `https://github.com/mblode/stratasync.git` directly through SwiftPM, initially pinned to `45f373600943899af26150a21fcd1c1d92bceaa6`. Its local SDK snapshot and refresh tooling have been removed.

SDK edits belong here. To upgrade Done Bear, publish the verified SDK commit, update the immutable revision in its Xcode project, resolve and commit `Package.resolved`, and run the iOS consumer tests/build. Keep generic engine tests and shared corpus ownership in this repository.

`python3 scripts/swift-conformance-driver.py run < scenario.json` from the root exposes the common driver protocol. `version` and `capabilities` are also supported. The test-backed driver keeps build diagnostics on stderr and emits only the JSON result on stdout.
