import Foundation
import Testing
@testable import StrataSync

/// Group changes across real cold launches: a fresh SQLite handle and engine
/// per process lifetime on one account database, started the way a host does
/// (`ensureAccountReady(userId, groups: [])`).
///
/// `ServerModel` follows the reference server's group semantics: auth groups
/// are the user's groups plus their own id; a bootstrap reports requested ∩
/// authorized as `subscribedSyncGroups` and its `lastSyncId` is the newest
/// action visible to them; catch-up and live delivery rewrite a G action's
/// data to the reader's *current* authorized set; a G action is addressed to
/// the user's own group. Every payload is JSON round-tripped through the real
/// transport parsers.
@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct GroupChangeColdLaunchTests {
    static let user = "user-1"
    static let memberGroups = ["ws-home", "ws-work", "ws-family", "pp-private"]

    // MARK: Steady state

    /// Group actions that change nothing (the common case: a teammate moves a
    /// task between projects) must never quarantine, on any cold launch.
    @Test func noChangeGroupActionsNeverQuarantineAcrossColdLaunches() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let server = ServerModel(userId: Self.user, memberGroups: Self.memberGroups)
        server.seedRows()

        // Launch 1: first install, full bootstrap.
        let first = try await ColdLaunch.run(server: server, directory: directory)
        #expect(first.hydration == "storage(0)")  // first install: empty database
        #expect(first.bootstraps == ["initial"])
        let firstMeta = try await first.meta()
        #expect(Set(firstMeta.authoritativeGroups ?? []) == Set(Self.memberGroups + [Self.user]))
        #expect(!firstMeta.groupChangePending)
        // A live group action mid-session.
        server.notifyGroupsChanged()
        #expect(await waitUntil { server.hasLiveSubscriber })
        server.pushLiveGroupFrame()
        #expect(await waitUntil { first.events.labels.contains("bootstrapFinished(groupChange)") })
        #expect(!first.events.labels.contains { $0.hasPrefix("quarantine") })
        #expect(first.engine.isLocalDataReady)
        #expect(first.activities.reasons == [
            "StrataSync initial bootstrap",
            "StrataSync groupChange bootstrap",
        ])
        #expect(first.activities.outstanding == 0)
        await first.engine.stop()

        // App closed. Membership-neutral G actions queue up behind the cursor
        // (a server that re-announces groups on every audience change).
        server.notifyGroupsChanged()
        server.addRow(id: "task-new", group: "ws-work")
        server.notifyGroupsChanged()
        server.notifyGroupsChanged()

        // Launch 2: rows on screen at hydration, catch-up sees G, re-bootstraps
        // with rows still visible.
        let second = try await ColdLaunch.run(server: server, directory: directory)
        #expect(second.hydration == "storage(\(server.initialRowCount))")
        #expect(second.readyAtHydration)
        #expect(second.rowsAtHydration == server.initialRowCount)
        #expect(await waitUntil { second.events.labels.contains("bootstrapFinished(groupChange)") })
        #expect(!second.events.labels.contains { $0.hasPrefix("quarantine") })
        #expect(second.engine.isLocalDataReady)
        #expect(second.store.snapshot(modelName: TestRecord.modelName, id: "task-new") != nil)
        #expect(!(try await persistedMeta(directory)).groupChangePending)
        await second.engine.stop()

        // Launch 3: nothing new. The re-bootstrap's cursor passed every G, so no
        // further bootstrap and no quarantine.
        let third = try await ColdLaunch.run(server: server, directory: directory)
        #expect(third.readyAtHydration)
        #expect(third.rowsAtHydration == server.rowCount)
        try await Task.sleep(for: .milliseconds(200))
        #expect(third.bootstraps.isEmpty)
        #expect(!third.events.labels.contains { $0.hasPrefix("quarantine") })
        await third.engine.stop()
    }

    // MARK: Real removals

    enum Removal: String, CaseIterable, Sendable {
        /// A private project becomes workspace-visible. The user loses no rows
        /// (they move to ws-home), but the pp-private group goes away, and the
        /// client cannot know where its rows went until the replacement lands.
        case privateProjectMadeWorkspaceVisible
        /// A private project is deleted.
        case privateProjectDeleted
        /// A time-boxed grant lapses server-side without its own G action; the
        /// next unrelated G reports the smaller set.
        case supportGrantLapsed
    }

    /// One group removal quarantines once. If the reconcile bootstrap does not
    /// finish before the app is killed, every later cold launch hydrates blank
    /// (isLocalDataReady == false, the "Syncing tasks" spinner) until one does.
    /// After it commits, later no-change G actions do not re-arm it.
    @Test(arguments: Removal.allCases)
    func oneRemovalQuarantinesAndStaysLatchedUntilAReconcileCommits(_ removal: Removal) async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        var groups = Self.memberGroups
        if removal == .supportGrantLapsed { groups.append("ws-support-grant") }
        let server = ServerModel(userId: Self.user, memberGroups: groups)
        server.seedRows()

        let first = try await ColdLaunch.run(server: server, directory: directory)
        #expect(first.bootstraps == ["initial"])
        await first.engine.stop()

        switch removal {
        case .privateProjectMadeWorkspaceVisible:
            server.memberGroups.removeAll { $0 == "pp-private" }
            server.moveRows(from: "pp-private", to: "ws-home")
            server.notifyGroupsChanged()
        case .privateProjectDeleted:
            server.memberGroups.removeAll { $0 == "pp-private" }
            server.deleteRows(in: "pp-private")
            server.notifyGroupsChanged()
        case .supportGrantLapsed:
            server.memberGroups.removeAll { $0 == "ws-support-grant" }
            server.notifyGroupsChanged()
        }

        // Launch 2: rows visible at hydration, then catch-up quarantines and the
        // list blanks. The reconcile download is still running when the user
        // leaves and iOS kills the app.
        server.holdBootstrap = true
        let second = try await ColdLaunch.run(server: server, directory: directory)
        #expect(second.readyAtHydration)
        #expect(second.rowsAtHydration == server.initialRowCount)
        #expect(await waitUntil { second.events.labels.contains("quarantineEntered(groupRemoved)") })
        #expect(!second.engine.isLocalDataReady)
        #expect(!second.store.hasLoadedData)
        #expect(await waitUntil { server.heldBootstraps > 0 })
        // Backgrounding here keeps the process running: the download holds
        // background time until it commits.
        #expect(second.activities.reasons == ["StrataSync groupChange bootstrap"])
        #expect(second.activities.outstanding == 1)
        await second.engine.stop()
        #expect(try await persistedMeta(directory).groupChangePending)

        // Launch 3 and 4: each cold launch hydrates quarantined -> spinner,
        // re-downloads from scratch, and loses it again if killed.
        for _ in 0..<2 {
            let held = server.heldBootstraps
            let launch = try await ColdLaunch.run(server: server, directory: directory)
            #expect(launch.hydration == "quarantined(0)")
            #expect(!launch.readyAtHydration)
            #expect(launch.rowsAtHydration == 0)
            #expect(await waitUntil { server.heldBootstraps > held })
            #expect(!launch.engine.isLocalDataReady)
            #expect(launch.activities.outstanding == 1)
            await launch.engine.stop()
        }

        // Launch 5: the reconcile finally completes.
        server.holdBootstrap = false
        let fifth = try await ColdLaunch.run(server: server, directory: directory)
        #expect(fifth.hydration == "quarantined(0)")
        #expect(await waitUntil { fifth.events.labels.contains("quarantineCleared") })
        #expect(fifth.engine.isLocalDataReady)
        #expect(fifth.store.hasLoadedData)
        #expect(!(try await persistedMeta(directory)).groupChangePending)
        #expect(fifth.activities.reasons == ["StrataSync groupChange bootstrap"])
        #expect(fifth.activities.outstanding == 0)
        await fifth.engine.stop()

        // Launch 6: further no-change G actions do not re-arm it.
        server.notifyGroupsChanged()
        let sixth = try await ColdLaunch.run(server: server, directory: directory)
        #expect(sixth.readyAtHydration)
        #expect(await waitUntil { sixth.events.labels.contains("bootstrapFinished(groupChange)") })
        #expect(!sixth.events.labels.contains { $0.hasPrefix("quarantine") })
        #expect(sixth.engine.isLocalDataReady)
        await sixth.engine.stop()
    }
}

extension GroupChangeColdLaunchTests {
    /// A reconcile that fails releases its background time and leaves the
    /// latch set, so the next start retries with rows still hidden.
    @Test func failedReconcileReleasesBackgroundTimeAndKeepsTheLatch() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let server = ServerModel(userId: Self.user, memberGroups: Self.memberGroups)
        server.seedRows()
        let first = try await ColdLaunch.run(server: server, directory: directory)
        await first.engine.stop()

        server.memberGroups.removeAll { $0 == "pp-private" }
        server.notifyGroupsChanged()
        server.failBootstrap = true
        let second = try await ColdLaunch.run(server: server, directory: directory)
        #expect(await waitUntil { second.events.labels.contains("bootstrapFailed(groupChange)") })
        #expect(second.events.labels.contains("quarantineEntered(groupRemoved)"))
        #expect(second.activities.reasons.first == "StrataSync groupChange bootstrap")
        #expect(second.activities.outstanding == 0)
        #expect(!second.engine.isLocalDataReady)
        await second.engine.stop()
        #expect(try await persistedMeta(directory).groupChangePending)
    }
}

// MARK: - Cold launch harness

/// One process lifetime: a fresh SQLite handle, model store and engine on the
/// same on-disk account database, started the way AccountStartup does
/// (ensureAccountReady(userId, groups: [])). The REST catch-up is held until
/// the hydrated state has been sampled, so the sample is what the first frame
/// of the task list sees.
@MainActor
private final class ColdLaunch {
    let engine: SyncEngine
    let store: SyncModelStore
    let storage: SQLiteStorage
    let events = Recorder()
    let activities = BackgroundActivities()
    var readyAtHydration = false
    var rowsAtHydration = 0
    var hydration = "none"
    var bootstraps: [String] {
        events.labels.compactMap { label in
            guard label.hasPrefix("bootstrapStarted(") else { return nil }
            return String(label.dropFirst("bootstrapStarted(".count).dropLast())
        }
    }

    private init(server: ServerModel, directory: URL) {
        storage = SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory)
        store = SyncModelStore()
        let activities = activities
        let runtime = SyncRuntime(
            now: { Date().timeIntervalSince1970 * 1000.0 },
            transactionId: { UUID().uuidString },
            sleep: { try await Task.sleep(for: .seconds($0)) },
            beginBackgroundActivity: { activities.begin($0) }
        )
        engine = SyncEngine(
            transport: server,
            storage: storage,
            modelStore: store,
            schemaHash: "v1",
            runtime: runtime
        )
        engine.register(TestRecord.self)
        engine.onEvent = events.record
    }

    func meta() async throws -> StorageMeta { await storage.getMeta() }

    static func run(server: ServerModel, directory: URL) async throws -> ColdLaunch {
        let launch = ColdLaunch(server: server, directory: directory)
        server.holdCatchUp = true
        let ready = Task { try await launch.engine.ensureAccountReady(GroupChangeColdLaunchTests.user, groups: []) }
        let sampled = await waitUntil {
            server.catchUpHeld || launch.events.labels.contains { $0.hasPrefix("bootstrapStarted(") }
        }
        #expect(sampled)
        launch.readyAtHydration = launch.engine.isLocalDataReady
        launch.rowsAtHydration = launch.store.map(for: TestRecord.self)?.allDictionaries().count ?? 0
        launch.hydration = launch.events.labels.first { $0.hasPrefix("localHydration(") }
            .map { String($0.dropFirst("localHydration(".count).dropLast()) } ?? "none"
        server.releaseCatchUp()
        if server.holdBootstrap {
            // The download never completes in this process lifetime; the
            // launch is "killed" by stop() without awaiting readiness.
            _ = await waitUntil { server.heldBootstraps > 0 || launch.engine.state == .syncing }
        } else {
            try await ready.value
        }
        return launch
    }
}

/// Records background-time requests: what was asked for and what is still held.
@MainActor
private final class BackgroundActivities {
    private(set) var reasons: [String] = []
    private(set) var outstanding = 0

    func begin(_ reason: String) -> SyncBackgroundActivity {
        reasons.append(reason)
        outstanding += 1
        var ended = false
        return SyncBackgroundActivity { [weak self] in
            MainActor.assumeIsolated {
                guard !ended else { return }
                ended = true
                self?.outstanding -= 1
            }
        }
    }
}

@MainActor
private final class Recorder {
    private(set) var labels: [String] = []
    func record(_ event: SyncClientEvent) {
        switch event {
        case .bootstrapStarted(let reason): labels.append("bootstrapStarted(\(reason.rawValue))")
        case .bootstrapFinished(let reason, _, _): labels.append("bootstrapFinished(\(reason.rawValue))")
        case .bootstrapFailed(let reason, _): labels.append("bootstrapFailed(\(reason.rawValue))")
        case .quarantineEntered(let reason): labels.append("quarantineEntered(\(reason.rawValue))")
        case .quarantineCleared: labels.append("quarantineCleared")
        case .localHydration(let outcome, let rows): labels.append("localHydration(\(outcome.rawValue)(\(rows)))")
        default: break
        }
    }
}

// MARK: - Server model

@MainActor
private final class ServerModel: SyncTransport {
    struct Action {
        let id: Int
        let action: String
        let groupId: String?
        let modelName: String
        let modelId: String
        let data: [String: Any]
    }

    let userId: String
    var memberGroups: [String]
    private var rows: [(id: String, group: String)] = []
    private var actions: [Action] = []
    private var nextId = 100
    private(set) var initialRowCount = 0
    var rowCount: Int { rows.count }

    var holdCatchUp = false
    private(set) var catchUpHeld = false
    private var catchUpWaiters: [CheckedContinuation<Void, Never>] = []
    var holdBootstrap = false
    var failBootstrap = false
    private(set) var heldBootstraps = 0
    private var liveContinuation: AsyncThrowingStream<DeltaPacket, Error>.Continuation?
    var hasLiveSubscriber: Bool { liveContinuation != nil }

    init(userId: String, memberGroups: [String]) {
        self.userId = userId
        self.memberGroups = memberGroups
        super.init(
            syncEndpoint: "https://example.test/sync",
            wsEndpoint: "wss://example.test/sync/ws",
            getToken: { "token" }
        )
    }

    /// resolveAuthorizedGroups in "authoritative" mode: resolveGroups + userId.
    var authorizedGroups: [String] {
        var seen = Set<String>()
        return (memberGroups + [userId]).filter { seen.insert($0).inserted }
    }

    func seedRows() {
        for group in memberGroups {
            for index in 0..<3 { addRow(id: "\(group)-task-\(index)", group: group) }
        }
        initialRowCount = rows.count
    }

    func addRow(id: String, group: String) {
        rows.append((id, group))
        append(action: "I", groupId: group, modelName: TestRecord.modelName, modelId: id, data: row(id))
    }

    func moveRows(from: String, to: String) {
        rows = rows.map { $0.group == from ? ($0.id, to) : $0 }
    }

    func deleteRows(in group: String) {
        rows.removeAll { $0.group == group }
    }

    func notifyGroupsChanged() {
        append(action: "G", groupId: userId, modelName: "__sync_groups__", modelId: userId,
               data: ["subscribedSyncGroups": authorizedGroups])
    }

    /// The WS delivery of the latest G: data rewritten to the re-authorized set.
    func pushLiveGroupFrame() {
        guard let latest = actions.last(where: { $0.action == "G" }) else { return }
        let wire = wireAction(latest, data: ["subscribedSyncGroups": authorizedGroups])
        let frame: [String: Any] = ["type": "delta", "packet": ["actions": [wire], "lastSyncId": String(latest.id)]]
        liveContinuation?.yield(try! parseDeltaPacket(roundTrip(frame))!)
    }

    func releaseCatchUp() {
        holdCatchUp = false
        catchUpHeld = false
        for waiter in catchUpWaiters { waiter.resume() }
        catchUpWaiters.removeAll()
    }

    private func append(action: String, groupId: String?, modelName: String, modelId: String, data: [String: Any]) {
        nextId += 1
        actions.append(Action(id: nextId, action: action, groupId: groupId, modelName: modelName, modelId: modelId, data: data))
    }

    private func visible(_ action: Action, to groups: [String]) -> Bool {
        guard let groupId = action.groupId else { return true }
        return groups.contains(groupId)
    }

    private func wireAction(_ action: Action, data: [String: Any]) -> [String: Any] {
        [
            "action": action.action,
            "createdAt": "2026-12-06T00:00:00.000Z",
            "data": data,
            "groupId": action.groupId ?? NSNull(),
            "modelId": action.modelId,
            "modelName": action.modelName,
            "syncId": String(action.id),
        ]
    }

    override func bootstrap(syncGroups: [String]) -> AsyncThrowingStream<BootstrapEvent, Error> {
        let authorized = authorizedGroups
        let groups = syncGroups.isEmpty ? authorized : syncGroups.filter(authorized.contains)
        let lastSyncId = actions.filter { visible($0, to: groups) }.map(\.id).max() ?? 0
        let scoped = rows.filter { groups.contains($0.group) }
        var lines = [jsonLine([
            "lastSyncId": String(lastSyncId),
            "returnedModelsCount": [TestRecord.modelName: scoped.count],
            "schemaHash": "v1",
            "subscribedSyncGroups": groups,
        ])]
        for scopedRow in scoped {
            var line = row(scopedRow.id)
            line["__class"] = TestRecord.modelName
            lines.append(jsonLine(line))
        }
        lines.append(jsonLine(["rowCount": scoped.count, "type": "end"]))
        let events = lines.compactMap { try! parseBootstrapLine($0) }
        if failBootstrap {
            return AsyncThrowingStream { $0.finish(throwing: URLError(.notConnectedToInternet)) }
        }
        if holdBootstrap {
            heldBootstraps += 1
            return AsyncThrowingStream { _ in }
        }
        return AsyncThrowingStream { continuation in
            for event in events { continuation.yield(event) }
            continuation.finish()
        }
    }

    override func fetchDeltas(after: SyncId, limit: Int?) async throws -> DeltaPacket {
        if holdCatchUp {
            catchUpHeld = true
            await withCheckedContinuation { catchUpWaiters.append($0) }
        }
        let authorized = authorizedGroups
        let cursor = Int(after) ?? 0
        let page = actions.filter { $0.id > cursor && visible($0, to: authorized) }
        let wire = page.map { action in
            wireAction(action, data: action.action == "G" ? ["subscribedSyncGroups": authorized] : action.data)
        }
        let body: [String: Any] = [
            "actions": wire,
            "hasMore": false,
            "lastSyncId": page.last.map { String($0.id) } ?? after,
        ]
        return try parseDeltaPacket(roundTrip(body))!
    }

    override func subscribe(cursorProvider: @escaping () -> SyncId, groups: [String]) -> AsyncThrowingStream<DeltaPacket, Error> {
        AsyncThrowingStream { continuation in
            self.liveContinuation = continuation
        }
    }

    override func mutate(batch: TransactionBatch) async throws -> MutateResult {
        MutateResult(success: true, lastSyncId: zeroSyncId, results: [])
    }

    override func close() async {
        liveContinuation?.finish()
        liveContinuation = nil
    }

    private func roundTrip(_ object: [String: Any]) throws -> Any {
        try JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: object))
    }

    private func jsonLine(_ object: [String: Any]) -> String {
        String(data: try! JSONSerialization.data(withJSONObject: object), encoding: .utf8)!
    }
}

// MARK: - Helpers

private func row(_ id: String) -> [String: Any] {
    ["id": id, "title": id, "category": "inbox"]
}

@MainActor
private func waitUntil(timeout: TimeInterval = 3, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}

/// Reads the account's durable meta through a fresh handle, as the next
/// process would.
private func persistedMeta(_ directory: URL) async throws -> StorageMeta {
    let storage = SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory)
    try await storage.selectAccount(GroupChangeColdLaunchTests.user)
    try await storage.open()
    let meta = await storage.getMeta()
    try await storage.close()
    return meta
}

private func makeTemporaryDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("amt1369-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}
