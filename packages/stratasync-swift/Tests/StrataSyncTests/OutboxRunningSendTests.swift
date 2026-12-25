import Foundation
import Testing
@testable import StrataSync

/// A send that is already running is left alone by the outbox's own timers: a
/// later edit, a replay or a retry must not cancel it. A reset still does.
@MainActor
@Suite(.serialized)
struct OutboxRunningSendTests {
    @Test(arguments: [1, 100])
    func laterEditLeavesTheRunningSendAlone(maxBatchSize: Int) async throws {
        try await withOutbox(maxBatchSize: maxBatchSize) { outbox, _, server in
            try await outbox.add("row-1")
            #expect(await eventually { server.started.count == 1 })
            try await outbox.add("row-2")
            server.held = false
            #expect(await eventually { server.answered.flatMap(\.self).contains("row-2") })

            #expect(server.cancelled.isEmpty)
        }
    }

    @Test(arguments: [1, 100])
    func rowsAroundARunningSendAreEachSentOnceInOrder(maxBatchSize: Int) async throws {
        try await withOutbox(maxBatchSize: maxBatchSize) { outbox, storage, server in
            try await outbox.add("row-1")
            #expect(await eventually { server.started.count == 1 })
            try await outbox.add("row-2")
            server.held = false
            #expect(await eventually {
                let rows = await storage.getOutbox()
                return rows.count == 2 && rows.allSatisfy { $0.state == .awaitingSync }
            })

            #expect(server.started == [["row-1"], ["row-2"]])
        }
    }

    @Test func replayLeavesTheRunningSendAlone() async throws {
        try await withOutbox { outbox, _, server in
            try await outbox.add("row-1")
            #expect(await eventually { server.started.count == 1 })
            let replay = Task { @MainActor in try await outbox.processPendingTransactions() }
            try await Task.sleep(for: .milliseconds(50))
            server.held = false
            try await replay.value
            #expect(await eventually { !server.answered.isEmpty })

            #expect(server.cancelled.isEmpty)
            #expect(server.started == [["row-1"]])
        }
    }

    @Test func retryDoesNotCancelTheBatchAfterIt() async throws {
        try await withOutbox(maxBatchSize: 1) { outbox, _, server in
            server.failures = 1
            try await outbox.add("row-1")
            #expect(await eventually { server.started.count == 1 })
            try await outbox.add("row-2")
            server.held = false
            #expect(await eventually { server.answered.count == 2 })

            #expect(server.cancelled.isEmpty)
            #expect(server.started == [["row-1"], ["row-1"], ["row-2"]])
        }
    }

    @Test(arguments: [false, true])
    func resetStopsTheRunningSend(editedSince: Bool) async throws {
        try await withOutbox { outbox, storage, server in
            try await outbox.add("row-1")
            #expect(await eventually { server.started.count == 1 })
            if editedSince { try await outbox.add("row-2") }

            await outbox.resetForAccountBoundary()

            #expect(await eventually { server.cancelled == [["row-1"]] })
            #expect(server.started == [["row-1"]])
            #expect(await storage.getOutbox().allSatisfy { $0.state == .queued })
        }
    }

    private func withOutbox(
        maxBatchSize: Int = 100,
        _ body: (OutboxManager, SQLiteStorage, CancellableServer) async throws -> Void
    ) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let storage = SQLiteStorage(dbName: "outbox", directory: directory)
        try await storage.open()
        let server = CancellableServer()
        let transport = MockSyncTransport()
        transport.mutateHandler = { try await server.answer($0) }
        let outbox = OutboxManager(
            storage: storage, transport: transport, clientId: "client-a",
            maxBatchSize: maxBatchSize, baseRetryDelay: 0.01
        )

        try await body(outbox, storage, server)

        server.held = false
        await outbox.resetForAccountBoundary()
        try await storage.close()
    }
}

/// Holds each send until released, and gives up on it when its task is
/// cancelled, as `URLSession` does.
@MainActor
private final class CancellableServer {
    var held = true
    var failures = 0
    private(set) var started: [[String]] = []
    private(set) var answered: [[String]] = []
    private(set) var cancelled: [[String]] = []

    func answer(_ batch: TransactionBatch) async throws -> MutateResult {
        let ids = batch.transactions.map(\.modelId)
        started.append(ids)
        do {
            while held { try await Task.sleep(for: .milliseconds(5)) }
            try Task.checkCancellation()
        } catch {
            cancelled.append(ids)
            throw error
        }
        if failures > 0 {
            failures -= 1
            throw URLError(.badServerResponse)
        }
        answered.append(ids)
        return MutateResult(success: true, lastSyncId: "1", results: batch.transactions.map {
            TransactionResult(clientTxId: $0.clientTxId, success: true, syncId: "1", error: nil)
        })
    }
}

private extension OutboxManager {
    func add(_ id: String) async throws {
        _ = try await insert(modelName: TestRecord.modelName, modelId: id, data: ["id": id])
    }
}

@MainActor
private func eventually(_ condition: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
        if await condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return await condition()
}
