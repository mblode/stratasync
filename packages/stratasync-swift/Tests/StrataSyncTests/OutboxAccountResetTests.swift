import Foundation
import Testing
@testable import StrataSync

/// An account reset must return without waiting on the network, keep every
/// unsent row durable, and leave nothing from the abandoned session acting on
/// the next one. With 200 or more rows queued behind an in-flight send, the
/// replacement batch task parked as a flush waiter that only the abandoned
/// send could resume, so the reset awaited it forever.
@MainActor
@Suite(.serialized)
struct OutboxAccountResetTests {
    @Test(arguments: [250, 1_000])
    func signOutWithLargeOutboxBehindInFlightSendReturnsAndKeepsRows(rowCount: Int) async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let harness = Harness(directory: directory)
        defer { harness.send.release() }

        try await harness.engine.resetForAccount("account-a")
        let ids = try await harness.queueRowsBehindHeldSend(rowCount)

        let signedOut = await harness.finishesPromptly { try await harness.engine.resetForAccount(nil) }
        #expect(signedOut, "sign-out with \(rowCount) unsent rows did not return")
        guard signedOut else { return }
        #expect(harness.engine.boundAccountId == nil)

        harness.send.release()
        try await harness.engine.resetForAccount("account-a")
        let outbox = await harness.storage.getOutbox()
        #expect(Set(outbox.map(\.modelId)) == Set(ids))
        #expect(outbox.allSatisfy(isUnsent))
        await harness.engine.stop()
    }

    @Test(arguments: [250, 1_000])
    func accountSwitchWithLargeOutboxBehindInFlightSendReturnsAndKeepsRows(rowCount: Int) async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let harness = Harness(directory: directory)
        defer { harness.send.release() }

        try await harness.engine.resetForAccount("account-a")
        let ids = try await harness.queueRowsBehindHeldSend(rowCount)

        let switched = await harness.finishesPromptly { try await harness.engine.resetForAccount("account-b") }
        #expect(switched, "account switch with \(rowCount) unsent rows did not return")
        guard switched else { return }
        #expect(harness.engine.boundAccountId == "account-b")
        #expect(await harness.storage.getOutbox().isEmpty)

        harness.send.release()
        let sentBeforeWrite = harness.transport.mutateBatches.count
        try await harness.engine.createOptimisticAndQueue(
            modelName: TestRecord.modelName,
            data: ["id": "b-record", "title": "B", "category": "inbox"]
        )
        #expect(await waitUntil {
            harness.transport.mutateBatches.dropFirst(sentBeforeWrite)
                .contains { $0.transactions.map(\.modelId) == ["b-record"] }
        })

        try await harness.engine.resetForAccount("account-a")
        let outbox = await harness.storage.getOutbox()
        #expect(Set(outbox.map(\.modelId)) == Set(ids))
        #expect(outbox.allSatisfy(isUnsent))
        await harness.engine.stop()
    }

    /// The reset itself, below the engine: every row queued before it is sent
    /// again by the next session's replay, including counts either side of
    /// two full batches.
    @Test(arguments: [99, 100, 199, 200, 201, 250, 1_000])
    func resetBehindInFlightSendReplaysEveryRow(rowCount: Int) async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = SQLiteStorage(dbName: "outbox", directory: directory)
        try await storage.open()
        let transport = MockSyncTransport()
        let send = HeldSend()
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return MutateResult(
                success: true,
                lastSyncId: "1",
                results: batch.transactions.map {
                    TransactionResult(clientTxId: $0.clientTxId, success: true, syncId: "1", error: nil)
                }
            )
        }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a")
        defer { send.release() }

        send.hold()
        var ids: [String] = []
        for index in 0 ..< rowCount {
            ids.append(try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-\(index)", data: ["id": "row-\(index)"]).clientTxId)
        }
        #expect(await waitUntil { send.heldCount > 0 })

        var reset = false
        let resetTask = Task { @MainActor in
            await outbox.resetForAccountBoundary()
            reset = true
        }
        #expect(await waitUntil(timeout: 10) { reset }, "reset with \(rowCount) unsent rows did not return")
        guard reset else { return }
        await resetTask.value
        #expect(await storage.getOutbox().allSatisfy { $0.state == .queued })

        send.release()
        let sentBeforeReplay = transport.mutateBatches.count
        try await outbox.processPendingTransactions()
        #expect(await waitUntil {
            Set(transport.mutateBatches.dropFirst(sentBeforeReplay).flatMap(\.transactions).map(\.clientTxId)) == Set(ids)
        })
        #expect(await waitUntil { await storage.getOutbox().allSatisfy { $0.state == .awaitingSync } })
        await outbox.resetForAccountBoundary()
        try await storage.close()
    }

    @Test(arguments: [100, 200])
    func resetRightAfterAFullBatchSendsNothing(rowCount: Int) async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = SQLiteStorage(dbName: "outbox", directory: directory)
        try await storage.open()
        let transport = MockSyncTransport()
        let send = HeldSend()
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return acknowledged(batch)
        }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", batchDelay: 10)
        defer { send.release() }

        send.hold()
        for index in 0 ..< rowCount - 1 {
            _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-\(index)", data: ["id": "row-\(index)"])
        }
        if rowCount > 100 {
            #expect(await waitUntil { send.heldCount == 1 })
        }
        let sentBefore = transport.mutateBatches.count

        _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-last", data: ["id": "row-last"])
        let reset = await finishesPromptly { await outbox.resetForAccountBoundary() }
        #expect(reset, "reset right after row \(rowCount) did not return")
        guard reset else { return }
        try await Task.sleep(for: .milliseconds(100))

        #expect(transport.mutateBatches.count == sentBefore)
        #expect(await storage.getOutbox().allSatisfy { $0.state == .queued })
        try await storage.close()
    }

    @Test func abandonedReplayDoesNotSendAfterReset() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = SQLiteStorage(dbName: "outbox", directory: directory)
        try await storage.open()
        let transport = MockSyncTransport()
        let send = HeldSend()
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return acknowledged(batch)
        }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", batchDelay: 10, maxBatchSize: 2)
        defer { send.release() }

        send.hold()
        for index in 0 ..< 3 {
            _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-\(index)", data: ["id": "row-\(index)"])
        }
        #expect(await waitUntil { send.heldCount == 1 })
        var replayReturned = false
        Task { @MainActor in
            try? await outbox.processPendingTransactions()
            replayReturned = true
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(!replayReturned)

        let reset = await finishesPromptly { await outbox.resetForAccountBoundary() }
        #expect(reset, "reset with a replay waiting on the flush did not return")
        guard reset else { return }
        #expect(await waitUntil { replayReturned })
        try await Task.sleep(for: .milliseconds(150))

        #expect(transport.mutateBatches.count == 1)
        try await storage.close()
    }

    @Test func abandonedSendFailureDoesNotLeakRowsIntoTheNextAccount() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = HookedStorage(SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory))
        let transport = MockSyncTransport()
        var sendCount = 0
        transport.mutateHandler = { batch in
            sendCount += 1
            if sendCount == 1 { throw URLError(.badServerResponse) }
            return acknowledged(batch)
        }
        let pause = PauseGate()
        defer { pause.resumeAll() }
        var outboxUpdates = 0
        storage.beforeUpdateOutbox = {
            outboxUpdates += 1
            // 100 updates mark the first batch sent; pause inside the failure requeue.
            if outboxUpdates == 102 { await pause.wait() }
        }
        let modelStore = SyncModelStore()
        modelStore.register(TestRecord.self)
        let engine = SyncEngine(transport: transport, storage: storage, modelStore: modelStore)
        try await engine.resetForAccount("account-a")

        var persistence: [Task<Void, Error>] = []
        for index in 0 ..< 101 {
            persistence.append(try engine.createOptimisticIfAbsent(
                modelName: TestRecord.modelName,
                data: ["id": "a-\(index)", "title": "A", "category": "inbox"],
                existingId: { nil }
            ).persistence)
        }
        for task in persistence { try await task.value }
        #expect(await waitUntil { pause.waitingCount == 1 })

        let switched = await finishesPromptly { try await engine.resetForAccount("account-b") }
        #expect(switched, "account switch during a failed send did not return")
        guard switched else { return }
        pause.resumeAll()
        try await Task.sleep(for: .milliseconds(100))

        let sentBeforeWrite = transport.mutateBatches.count
        try await engine.createOptimisticAndQueue(
            modelName: TestRecord.modelName,
            data: ["id": "b-0", "title": "B", "category": "inbox"]
        )
        #expect(await waitUntil { transport.mutateBatches.count > sentBeforeWrite })
        try await Task.sleep(for: .milliseconds(100))
        let sentInAccountB = transport.mutateBatches.dropFirst(sentBeforeWrite).flatMap(\.transactions).map(\.modelId)
        #expect(sentInAccountB == ["b-0"])
        await engine.stop()
    }

    /// A replay reads the outbox across awaits, so a write queued meanwhile
    /// must not start a send the replay then treats as abandoned.
    @Test func replayRacingALiveFlushSendsEachRowOnce() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = HookedStorage(SQLiteStorage(dbName: "outbox", directory: directory))
        try await storage.open()
        let transport = MockSyncTransport()
        let send = HeldSend()
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return refused(batch)
        }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", maxBatchSize: 1)
        var rejected: [String] = []
        outbox.onTransactionRejected = { rejected.append($0.modelId) }
        let pause = PauseGate()
        defer {
            pause.resumeAll()
            send.release()
        }

        storage.beforeGetOutbox = {
            storage.beforeGetOutbox = nil
            await pause.wait()
        }
        var replayed = false
        Task { @MainActor in
            try? await outbox.processPendingTransactions()
            replayed = true
        }
        #expect(await waitUntil { pause.waitingCount == 1 })

        send.hold()
        _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-0", data: ["id": "row-0"])
        try await Task.sleep(for: .milliseconds(100))
        pause.resumeAll()
        #expect(await waitUntil { replayed })
        try await Task.sleep(for: .milliseconds(100))
        send.release()
        #expect(await waitUntil { !rejected.isEmpty })
        try await Task.sleep(for: .milliseconds(100))

        #expect(transport.mutateBatches.count == 1)
        #expect(rejected == ["row-0"])
        await outbox.resetForAccountBoundary()
        try await storage.close()
    }

    /// The replay can read a row that is saved while its write has not
    /// returned, so the row is not in the pending batch yet.
    @Test func replayDoesNotQueueARowWhoseWriteHasNotReturned() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = HookedStorage(SQLiteStorage(dbName: "outbox", directory: directory))
        try await storage.open()
        let transport = MockSyncTransport()
        transport.mutateHandler = { acknowledged($0) }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", maxBatchSize: 1)
        let pause = PauseGate()
        defer { pause.resumeAll() }

        storage.afterAddToOutbox = { await pause.wait() }
        var written = false
        Task { @MainActor in
            _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-0", data: ["id": "row-0"])
            written = true
        }
        #expect(await waitUntil { pause.waitingCount == 1 })
        try await outbox.processPendingTransactions()
        try await Task.sleep(for: .milliseconds(100))
        pause.resumeAll()
        #expect(await waitUntil { written })
        #expect(await waitUntil { !transport.mutateBatches.isEmpty })
        try await Task.sleep(for: .milliseconds(100))

        #expect(transport.mutateBatches.flatMap(\.transactions).map(\.modelId) == ["row-0"])
        await outbox.resetForAccountBoundary()
        try await storage.close()
    }

    @Test func resetLeavesTheNextSessionsInFlightRowSent() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = HookedStorage(SQLiteStorage(dbName: "outbox", directory: directory))
        try await storage.open()
        let transport = MockSyncTransport()
        let send = HeldSend()
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return acknowledged(batch)
        }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", maxBatchSize: 1)
        let pause = PauseGate()
        defer {
            pause.resumeAll()
            send.release()
        }

        // Hold the reset just before it reads the rows it has to park.
        storage.beforeGetOutbox = {
            storage.beforeGetOutbox = nil
            await pause.wait()
        }
        var reset = false
        Task { @MainActor in
            await outbox.resetForAccountBoundary()
            reset = true
        }
        #expect(await waitUntil { pause.waitingCount == 1 })

        send.hold()
        _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-next", data: ["id": "row-next"])
        try await Task.sleep(for: .milliseconds(100))
        pause.resumeAll()
        #expect(await waitUntil { reset })
        #expect(await waitUntil { send.heldCount == 1 })
        try await Task.sleep(for: .milliseconds(100))

        #expect(await storage.getOutbox().map(\.state) == [.sent])
        send.release()
        #expect(await waitUntil { await storage.getOutbox().map(\.state) == [.awaitingSync] })
        #expect(transport.mutateBatches.count == 1)
        await outbox.resetForAccountBoundary()
        try await storage.close()
    }

    /// An adapter may run a write after writes that were asked for later. The
    /// abandoned send's `.sent` mark must not land on top of the reset.
    @Test func abandonedSentMarkThatRunsAfterTheResetLeavesTheRowQueued() async throws {
        let directory = try makeTemporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = HookedStorage(SQLiteStorage(dbName: "outbox", directory: directory))
        try await storage.open()
        let transport = MockSyncTransport()
        transport.mutateHandler = { acknowledged($0) }
        let outbox = OutboxManager(storage: storage, transport: transport, clientId: "client-a", maxBatchSize: 1)
        let pause = PauseGate()
        defer { pause.resumeAll() }

        var markedSent = false
        storage.beforeUpdateOutbox = {
            storage.beforeUpdateOutbox = nil
            await pause.wait()
        }
        storage.afterUpdateOutbox = { markedSent = true }
        _ = try await outbox.insert(modelName: TestRecord.modelName, modelId: "row-0", data: ["id": "row-0"])
        #expect(await waitUntil { pause.waitingCount == 1 })

        await outbox.resetForAccountBoundary()
        pause.resumeAll()
        #expect(await waitUntil { markedSent })

        #expect(await storage.getOutbox().map(\.state) == [.queued])
        #expect(transport.mutateBatches.isEmpty)
        try await storage.close()
    }
}

private func acknowledged(_ batch: TransactionBatch) -> MutateResult {
    MutateResult(
        success: true,
        lastSyncId: "1",
        results: batch.transactions.map {
            TransactionResult(clientTxId: $0.clientTxId, success: true, syncId: "1", error: nil)
        }
    )
}

private func refused(_ batch: TransactionBatch) -> MutateResult {
    MutateResult(
        success: false,
        lastSyncId: "1",
        results: batch.transactions.map {
            TransactionResult(clientTxId: $0.clientTxId, success: false, syncId: nil, error: "refused")
        }
    )
}

/// Rows the server has not acknowledged. `.sent` rows left by an abandoned
/// send are reset to `.queued` by the next session's replay.
private func isUnsent(_ transaction: Transaction) -> Bool {
    transaction.state == .queued || transaction.state == .sent
}

@MainActor
private final class Harness {
    let storage: SQLiteStorage
    let transport = MockSyncTransport()
    let send = HeldSend()
    let engine: SyncEngine

    init(directory: URL) {
        storage = SQLiteStorage(accountScopedDBName: "sync", legacyOwnershipRules: [], directory: directory)
        let modelStore = SyncModelStore()
        modelStore.register(TestRecord.self)
        engine = SyncEngine(transport: transport, storage: storage, modelStore: modelStore)
        let send = send
        transport.mutateHandler = { batch in
            await send.waitIfHeld()
            return MutateResult(
                success: true,
                lastSyncId: "1",
                results: batch.transactions.map {
                    TransactionResult(clientTxId: $0.clientTxId, success: true, syncId: "1", error: nil)
                }
            )
        }
    }

    /// Queues rows in one main-actor turn, as a bulk import does, so the first
    /// full batch is sent and held while the rest refill the pending batch.
    func queueRowsBehindHeldSend(_ count: Int) async throws -> [String] {
        send.hold()
        var ids: [String] = []
        var persistence: [Task<Void, Error>] = []
        for index in 0 ..< count {
            let created = try engine.createOptimisticIfAbsent(
                modelName: TestRecord.modelName,
                data: ["id": "row-\(index)", "title": "Row \(index)", "category": "inbox"],
                existingId: { nil }
            )
            ids.append(created.id)
            persistence.append(created.persistence)
        }
        for task in persistence {
            try await task.value
        }
        #expect(await waitUntil { self.send.heldCount > 0 })
        return ids
    }

    func finishesPromptly(_ operation: @escaping @MainActor () async throws -> Void) async -> Bool {
        await StrataSyncTests.finishesPromptly(operation)
    }
}

@MainActor
private func finishesPromptly(_ operation: @escaping @MainActor () async throws -> Void) async -> Bool {
    var finished = false
    let task = Task { @MainActor in
        try await operation()
        finished = true
    }
    let returned = await waitUntil(timeout: 10) { finished }
    if !returned { task.cancel() }
    return returned
}

/// A send that stays in flight until released and ignores task cancellation,
/// like a request already on the wire to a slow server.
@MainActor
private final class HeldSend {
    private var held = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private(set) var heldCount = 0

    func hold() { held = true }

    func release() {
        held = false
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }

    func waitIfHeld() async {
        guard held else { return }
        heldCount += 1
        await withCheckedContinuation { waiters.append($0) }
    }
}

@MainActor
private func waitUntil(timeout: TimeInterval = 5, _ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}

private func makeTemporaryDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("stratasync-outbox-reset-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}

@MainActor
private final class PauseGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    var waitingCount: Int { waiters.count }

    func wait() async {
        await withCheckedContinuation { waiters.append($0) }
    }

    func resumeAll() {
        let pending = waiters
        waiters.removeAll()
        for waiter in pending { waiter.resume() }
    }
}

/// SQLite storage with main-actor hooks around outbox calls, so a test can
/// pause a write, a send, a replay or a reset at a chosen await.
private final class HookedStorage: AccountScopedStorageAdapter, @unchecked Sendable {
    private let base: SQLiteStorage
    @MainActor var beforeUpdateOutbox: (() async -> Void)?
    @MainActor var afterUpdateOutbox: (() -> Void)?
    @MainActor var beforeGetOutbox: (() async -> Void)?
    @MainActor var afterAddToOutbox: (() async -> Void)?

    init(_ base: SQLiteStorage) {
        self.base = base
    }

    func open() async throws { try await base.open() }
    func close() async throws { try await base.close() }
    func selectAccount(_ accountId: String?) async throws { try await base.selectAccount(accountId) }
    func get(modelName: String, id: String) async -> [String: Any]? { await base.get(modelName: modelName, id: id) }
    func getAll(modelName: String) async -> [[String: Any]] { await base.getAll(modelName: modelName) }
    func put(modelName: String, id: String, data: [String: Any]) async throws { try await base.put(modelName: modelName, id: id, data: data) }
    func delete(modelName: String, id: String) async throws { try await base.delete(modelName: modelName, id: id) }
    func writeBatch(_ ops: [BatchOperation]) async throws { try await base.writeBatch(ops) }
    func getMeta() async -> StorageMeta { await base.getMeta() }
    func setMeta(_ meta: StorageMeta) async throws { try await base.setMeta(meta) }
    func getOutbox() async -> [Transaction] {
        if let hook = await MainActor.run(body: { self.beforeGetOutbox }) { await hook() }
        return await base.getOutbox()
    }
    func addToOutbox(_ tx: Transaction) async throws {
        try await base.addToOutbox(tx)
        if let hook = await MainActor.run(body: { self.afterAddToOutbox }) { await hook() }
    }
    func removeFromOutbox(clientTxId: String) async throws { try await base.removeFromOutbox(clientTxId: clientTxId) }
    func updateOutboxTransaction(clientTxId: String, updates: (inout Transaction) -> Void) async throws {
        if let hook = await MainActor.run(body: { self.beforeUpdateOutbox }) { await hook() }
        try await base.updateOutboxTransaction(clientTxId: clientTxId, updates: updates)
        await MainActor.run { self.afterUpdateOutbox?() }
    }
    func replaceSnapshot(records: [StoredModelRecord], meta: StorageMeta) async throws { try await base.replaceSnapshot(records: records, meta: meta) }
    func clear(preserveOutbox: Bool) async throws { try await base.clear(preserveOutbox: preserveOutbox) }
}
