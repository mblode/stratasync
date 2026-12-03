import Foundation
import Testing
@testable import StrataSync

/// An account reset must return promptly even when hundreds of unsent rows
/// are queued behind an in-flight send, and must keep every row durable.
/// When the pending batch refilled to `maxBatchSize` during a send, the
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
    @Test(arguments: [199, 200, 201, 250, 1_000])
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
        var finished = false
        let task = Task { @MainActor in
            try await operation()
            finished = true
        }
        let returned = await waitUntil(timeout: 10) { finished }
        if !returned { task.cancel() }
        return returned
    }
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
