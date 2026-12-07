import Foundation
import Testing
@testable import StrataSync

/// Staged local hydration: a host's ``SyncFirstPass`` rows are on screen
/// before the rest of the store loads, and nothing else about hydration
/// changes. Real SQLite, one account database per test.
@MainActor
@Suite(.serialized, .timeLimit(.minutes(1)))
struct StagedHydrationTests {
    static let firstPass = SyncFirstPass([
        TestRecord.modelName: .whereNull(["archivedAt"]),
        StagedGroup.modelName: .all,
    ])

    @Test func firstPassRowsAreVisibleWhileTheRestLoad() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["open-1", "open-2", "open-3"], archived: ["old-1", "old-2"])
        let (engine, events) = fixture.makeEngine(firstPass: Self.firstPass)

        fixture.storage.holdFullRead = true
        let reset = Task { try await engine.resetForAccount("account-a") }
        #expect(await waitUntil { fixture.storage.isHoldingFullRead })

        #expect(engine.isFirstPassReady)
        #expect(!engine.isLocalDataReady)
        #expect(fixture.taskIds(engine) == ["open-1", "open-2", "open-3"])
        #expect(engine.modelStore.snapshot(modelName: StagedGroup.modelName, id: "group-1") != nil)
        #expect(events.labels == ["localHydration(firstPass,4)"])

        fixture.storage.releaseFullRead()
        try await reset.value
        #expect(engine.isLocalDataReady)
        #expect(engine.isFirstPassReady)
        #expect(fixture.taskIds(engine) == ["old-1", "old-2", "open-1", "open-2", "open-3"])
        #expect(events.labels == ["localHydration(firstPass,4)", "localHydration(storage,6)"])
    }

    @Test func writesAreRefusedUntilTheWholeStoreIsLoaded() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["open-1"], archived: ["old-1"])
        let (engine, _) = fixture.makeEngine(firstPass: Self.firstPass)

        fixture.storage.holdFullRead = true
        let reset = Task { try await engine.resetForAccount("account-a") }
        #expect(await waitUntil { fixture.storage.isHoldingFullRead })

        await #expect(throws: SyncEngineError.self) {
            try await engine.update(modelName: TestRecord.modelName, id: "open-1", changes: ["title": "edited"])
        }
        await #expect(throws: SyncEngineError.self) {
            try await engine.create(modelName: TestRecord.modelName, data: row("new-1"))
        }
        await #expect(throws: SyncEngineError.self) {
            try await engine.archive(modelName: TestRecord.modelName, id: "open-1")
        }
        let queued = engine.updateOptimisticAndQueue(
            modelName: TestRecord.modelName,
            id: "open-1",
            changes: ["title": "edited"]
        )
        await #expect(throws: SyncEngineError.self) { try await queued?.value }
        #expect(engine.modelStore.snapshot(modelName: TestRecord.modelName, id: "open-1")?["title"] as? String == "open-1")
        #expect(await fixture.storage.getOutbox().isEmpty)

        fixture.storage.releaseFullRead()
        try await reset.value
        try await engine.update(modelName: TestRecord.modelName, id: "open-1", changes: ["title": "edited"])
        #expect(engine.modelStore.snapshot(modelName: TestRecord.modelName, id: "open-1")?["title"] as? String == "edited")
    }

    /// Pending work on first-pass rows shows on the first pass; pending work
    /// on deferred rows is not lost and shows once they load.
    @Test func pendingWorkReplaysAcrossBothPasses() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["open-1"], archived: ["old-1"])
        try await fixture.storage.selectAccount("account-a")
        try await fixture.storage.open()
        for transaction in [
            createUpdateTransaction(clientId: "c", modelName: TestRecord.modelName, modelId: "open-1",
                                    changes: ["title": "open edited"], original: ["title": "open-1"]),
            createUpdateTransaction(clientId: "c", modelName: TestRecord.modelName, modelId: "old-1",
                                    changes: ["title": "old edited"], original: ["title": "old-1"]),
            createInsertTransaction(clientId: "c", modelName: TestRecord.modelName, modelId: "new-1", data: row("new-1")),
            createUpdateTransaction(clientId: "c", modelName: TestRecord.modelName, modelId: "new-1",
                                    changes: ["title": "new edited"], original: ["title": "new-1"]),
        ] {
            try await fixture.storage.addToOutbox(transaction)
        }
        let (engine, _) = fixture.makeEngine(firstPass: Self.firstPass)

        fixture.storage.holdFullRead = true
        let reset = Task { try await engine.resetForAccount("account-a") }
        #expect(await waitUntil { fixture.storage.isHoldingFullRead })
        #expect(fixture.title(engine, "open-1") == "open edited")
        #expect(fixture.title(engine, "new-1") == "new edited")
        #expect(fixture.title(engine, "old-1") == nil)

        fixture.storage.releaseFullRead()
        try await reset.value
        #expect(fixture.title(engine, "open-1") == "open edited")
        #expect(fixture.title(engine, "new-1") == "new edited")
        #expect(fixture.title(engine, "old-1") == "old edited")
        #expect(engine.pendingCount == 4)
    }

    /// Switching account while the full load is still reading must not let the
    /// previous account's rows into the store, first-pass rows included.
    @Test func accountSwitchDuringTheFullLoadLeaksNothing() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["a-open"], archived: ["a-old"])
        try await fixture.seed(account: "account-b", open: ["b-open"], archived: ["b-old"])
        let (engine, events) = fixture.makeEngine(firstPass: Self.firstPass)

        fixture.storage.holdFullRead = true
        let first = Task { try await engine.resetForAccount("account-a") }
        #expect(await waitUntil { fixture.storage.isHoldingFullRead })
        #expect(fixture.taskIds(engine) == ["a-open"])

        fixture.storage.holdFullRead = false
        let second = Task { try await engine.resetForAccount("account-b") }
        try? await Task.sleep(for: .milliseconds(20))
        var sawAccountA: [String] = []
        let observer = Task { @MainActor in
            while !Task.isCancelled {
                sawAccountA += fixture.taskIds(engine).filter { $0.hasPrefix("a-") && $0 != "a-open" }
                try? await Task.sleep(for: .milliseconds(1))
            }
        }
        fixture.storage.releaseFullRead()
        await #expect(throws: CancellationError.self) { try await first.value }
        try await second.value
        observer.cancel()

        #expect(sawAccountA.isEmpty)
        #expect(fixture.taskIds(engine) == ["b-old", "b-open"])
        #expect(engine.boundAccountId == "account-b")
        #expect(engine.isLocalDataReady)
        #expect(events.labels == [
            "localHydration(firstPass,2)",
            "localHydration(firstPass,2)",
            "localHydration(storage,3)",
        ])
    }

    @Test func quarantineHydratesNothingAndRaisesNeitherFlag() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["open-1"], archived: ["old-1"], groupChangePending: true)
        let (engine, events) = fixture.makeEngine(firstPass: Self.firstPass)

        try await engine.resetForAccount("account-a")
        #expect(!engine.isFirstPassReady)
        #expect(!engine.isLocalDataReady)
        #expect(fixture.taskIds(engine).isEmpty)
        #expect(events.labels == ["localHydration(quarantined,0)"])
        #expect(fixture.storage.filteredReads == 0)
    }

    @Test func withoutAFirstPassHydrationIsUnchanged() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        try await fixture.seed(account: "account-a", open: ["open-1"], archived: ["old-1"])
        let (engine, events) = fixture.makeEngine(firstPass: nil)

        try await engine.resetForAccount("account-a")
        #expect(engine.isLocalDataReady)
        #expect(engine.isFirstPassReady)
        #expect(fixture.taskIds(engine) == ["old-1", "open-1"])
        #expect(events.labels == ["localHydration(storage,3)"])
        #expect(fixture.storage.filteredReads == 0)
    }

    /// SQLite's filter agrees with the in-memory default: an absent key and a
    /// JSON null both count as null, and a name a JSON path cannot carry
    /// still filters correctly.
    @Test func sqliteNullFilterMatchesTheInMemoryDefault() async throws {
        let fixture = try await Fixture()
        defer { fixture.remove() }
        let storage = fixture.storage.base
        try await storage.selectAccount("account-a")
        try await storage.open()
        try await storage.writeBatch([
            .put(modelName: "M", id: "absent", data: ["id": "absent"]),
            .put(modelName: "M", id: "null", data: ["id": "null", "doneAt": NSNull()]),
            .put(modelName: "M", id: "set", data: ["id": "set", "doneAt": 5.0]),
            .put(modelName: "M", id: "odd", data: ["id": "odd", "done.at\"": 1.0]),
            .put(modelName: "Other", id: "other", data: ["id": "other"]),
        ])
        func ids(_ rows: [[String: Any]]) -> [String] { rows.compactMap { $0["id"] as? String }.sorted() }

        #expect(ids(await storage.getAll(modelName: "M", whereNull: ["doneAt"])) == ["absent", "null", "odd"])
        #expect(ids(await storage.getAll(modelName: "M", whereNull: [])) == ["absent", "null", "odd", "set"])
        #expect(ids(await storage.getAll(modelName: "M", whereNull: ["done.at\""])) == ["absent", "null", "set"])
        let inMemory = MockStorageAdapter()
        for id in ["absent", "null", "set"] {
            try await inMemory.put(modelName: "M", id: id, data: id == "set" ? ["id": id, "doneAt": 5.0] : ["id": id, "doneAt": NSNull()])
        }
        #expect(ids(await inMemory.getAll(modelName: "M", whereNull: ["doneAt"])) == ["absent", "null"])
    }
}

// MARK: - Harness

struct StagedGroup: SyncModel {
    let id: String
    var name: String
    static let modelName = "StagedGroup"

    init(id: String, name: String) {
        self.id = id
        self.name = name
    }

    init(from dictionary: [String: Any]) throws {
        guard let id = dictionary["id"] as? String else { throw TestSupportError.missingField("id") }
        self.init(id: id, name: dictionary["name"] as? String ?? "")
    }

    func toDictionary() -> [String: Any] { ["id": id, "name": name] }

    func applying(changes: [String: Any]) -> StagedGroup {
        var copy = self
        if let name = changes["name"] as? String { copy.name = name }
        return copy
    }
}

@MainActor
private final class Fixture {
    let directory: URL
    let storage: HoldingStorage

    init() async throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("stratasync-staged-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        storage = HoldingStorage(directory: directory)
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }

    func seed(account: String, open: [String], archived: [String], groupChangePending: Bool = false) async throws {
        let seeding = SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory)
        try await seeding.selectAccount(account)
        try await seeding.open()
        var records = [StoredModelRecord(modelName: StagedGroup.modelName, id: "group-1", data: ["id": "group-1", "name": "Home"])]
        records += open.map { StoredModelRecord(modelName: TestRecord.modelName, id: $0, data: row($0)) }
        records += archived.map {
            var data = row($0)
            data["archivedAt"] = 1_765_000_000_000.0
            return StoredModelRecord(modelName: TestRecord.modelName, id: $0, data: data)
        }
        var meta = StorageMeta(lastSyncId: "10", subscribedGroups: ["ws-1"], clientId: "c", bootstrapComplete: true)
        meta.groupChangePending = groupChangePending
        try await seeding.replaceSnapshot(records: records, meta: meta)
        try await seeding.close()
    }

    func makeEngine(firstPass: SyncFirstPass?) -> (SyncEngine, EventLabels) {
        let modelStore = SyncModelStore()
        let engine = SyncEngine(transport: StagedTransport(), storage: storage, modelStore: modelStore)
        engine.register(TestRecord.self)
        engine.register(StagedGroup.self)
        engine.firstPass = firstPass
        let events = EventLabels()
        engine.onEvent = events.record
        return (engine, events)
    }

    func taskIds(_ engine: SyncEngine) -> [String] {
        (engine.modelStore.map(for: TestRecord.self)?.values.map(\.id) ?? []).sorted()
    }

    func title(_ engine: SyncEngine, _ id: String) -> String? {
        engine.modelStore.snapshot(modelName: TestRecord.modelName, id: id)?["title"] as? String
    }
}

@MainActor
private final class EventLabels {
    private(set) var labels: [String] = []
    func record(_ event: SyncClientEvent) {
        if case .localHydration(let outcome, let rowCount) = event {
            labels.append("localHydration(\(outcome.rawValue),\(rowCount))")
        }
    }
}

/// Real SQLite that can hold the full load's unfiltered `TestRecord` read, the
/// one a first pass never makes, so a test can look at the store in between.
private final class HoldingStorage: AccountScopedStorageAdapter, @unchecked Sendable {
    let base: SQLiteStorage
    @MainActor var holdFullRead = false
    @MainActor private(set) var isHoldingFullRead = false
    @MainActor private(set) var filteredReads = 0
    @MainActor private var waiters: [CheckedContinuation<Void, Never>] = []

    init(directory: URL) {
        base = SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory)
    }

    @MainActor func releaseFullRead() {
        holdFullRead = false
        isHoldingFullRead = false
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }

    @MainActor private func holdIfArmed() async {
        guard holdFullRead else { return }
        isHoldingFullRead = true
        await withCheckedContinuation { waiters.append($0) }
    }

    @MainActor private func countFilteredRead() { filteredReads += 1 }

    func getAll(modelName: String) async -> [[String: Any]] {
        if modelName == TestRecord.modelName { await holdIfArmed() }
        return await base.getAll(modelName: modelName)
    }

    func getAll(modelName: String, whereNull fields: [String]) async -> [[String: Any]] {
        await countFilteredRead()
        return await base.getAll(modelName: modelName, whereNull: fields)
    }

    func selectAccount(_ accountId: String?) async throws { try await base.selectAccount(accountId) }
    func open() async throws { try await base.open() }
    func close() async throws { try await base.close() }
    func get(modelName: String, id: String) async -> [String: Any]? { await base.get(modelName: modelName, id: id) }
    func put(modelName: String, id: String, data: [String: Any]) async throws { try await base.put(modelName: modelName, id: id, data: data) }
    func delete(modelName: String, id: String) async throws { try await base.delete(modelName: modelName, id: id) }
    func writeBatch(_ ops: [BatchOperation]) async throws { try await base.writeBatch(ops) }
    func getMeta() async -> StorageMeta { await base.getMeta() }
    func setMeta(_ meta: StorageMeta) async throws { try await base.setMeta(meta) }
    func getOutbox() async -> [Transaction] { await base.getOutbox() }
    func addToOutbox(_ tx: Transaction) async throws { try await base.addToOutbox(tx) }
    func removeFromOutbox(clientTxId: String) async throws { try await base.removeFromOutbox(clientTxId: clientTxId) }
    func updateOutboxTransaction(clientTxId: String, updates: (inout Transaction) -> Void) async throws {
        try await base.updateOutboxTransaction(clientTxId: clientTxId, updates: updates)
    }
    func replaceSnapshot(records: [StoredModelRecord], meta: StorageMeta) async throws {
        try await base.replaceSnapshot(records: records, meta: meta)
    }
    func clear(preserveOutbox: Bool) async throws { try await base.clear(preserveOutbox: preserveOutbox) }
}

@MainActor
private final class StagedTransport: SyncTransport {
    init() {
        super.init(syncEndpoint: "https://example.test/sync", wsEndpoint: "wss://example.test/sync/ws", getToken: { "t" })
    }
}

private func row(_ id: String) -> [String: Any] {
    ["id": id, "title": id, "category": "inbox"]
}

@MainActor
private func waitUntil(timeout: TimeInterval = 3, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(5))
    }
    return await condition()
}
