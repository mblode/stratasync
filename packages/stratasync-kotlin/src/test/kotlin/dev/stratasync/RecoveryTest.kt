package dev.stratasync

import kotlinx.serialization.json.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.io.IOException
import kotlin.test.*

class RecoveryTest {
    @TempDir lateinit var directory: Path
    private fun obj(json: String) = Json.parseToJsonElement(json).jsonObject
    private val models = listOf(obj("""{"name":"Task","groupKey":"workspaceId","fields":{"id":"id","workspaceId":"id","title":"string","sortOrder":"number"}}"""))
    private fun runtime(vararg ids: String) = FakeRuntime(buildJsonObject { put("clock", 1000); put("txIds", JsonArray(ids.map(::JsonPrimitive))) })
    private fun bootstrap(transport: ScriptedTransport, rows: List<JsonObject> = emptyList()) { transport.bootstraps.add(Bootstrap(rows, "100")) }
    private val initialRow = obj("""{"model":"Task","id":"t1","fields":{"id":"t1","title":"original","sortOrder":10}}""")

    @Test fun restartReplaysTheSameDurableTransaction() {
        val file = directory.resolve("account-a.json")
        val firstTransport = ScriptedTransport(); bootstrap(firstTransport)
        val first = SyncEngine(models, FileSyncStorage(file), firstTransport, runtime("tx1"), "c1")
        first.start(listOf("w1")); firstTransport.socket(true)
        first.mutate("INSERT", "Task", "t1", obj("""{"title":"offline"}""")); first.stop()
        val nextTransport = ScriptedTransport()
        val second = SyncEngine(models, FileSyncStorage(file), nextTransport, runtime(), "c1")
        second.start(listOf("w1")); nextTransport.socket(true)
        assertEquals("tx1", second.snapshot().outbox.single().string("clientTxId"))
        assertEquals("offline", second.rows().single()["fields"]!!.jsonObject.string("title"))
        assertEquals(0, nextTransport.counts["bootstrapCount"])
        assertEquals(1, nextTransport.counts["mutateCount"])
        second.stop()
    }

    @Test fun failedPersistenceDoesNotPublishOptimisticState() {
        val memory = MemorySyncStorage()
        var reject = false
        val storage = object : SyncStorage {
            override fun read() = memory.read()
            override fun commit(checkpoint: Checkpoint) { if (reject) throw IOException("Disk full"); memory.commit(checkpoint) }
        }
        val transport = ScriptedTransport(); bootstrap(transport)
        val engine = SyncEngine(models, storage, transport, runtime("tx1"), "c1")
        engine.start(listOf("w1")); reject = true
        assertFailsWith<IOException> { engine.mutate("INSERT", "Task", "t1", obj("""{"title":"must not appear"}""")) }
        assertTrue(engine.rows().isEmpty()); assertTrue(engine.snapshot().outbox.isEmpty())
        engine.stop()
    }

    @Test fun rejectionKeepsUnrelatedRemoteFields() {
        val time = runtime("tx1"); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        engine.mutate("UPDATE", "Task", "t1", obj("""{"title":"local"}""")); time.advance(50)
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"U","modelName":"Task","modelId":"t1","clientId":"other","data":{"sortOrder":20}}]}"""))
        transport.settle(MutationResult("tx1", error = "Denied"))
        val fields = engine.rows().single()["fields"]!!.jsonObject
        assertEquals("original", fields.string("title")); assertEquals(JsonPrimitive(20), fields["sortOrder"])
        assertTrue(engine.snapshot().outbox.isEmpty()); engine.stop()
    }

    @Test fun lateAckCannotChangeStoppedEngine() {
        val time = runtime("tx1"); val transport = ScriptedTransport(); bootstrap(transport)
        val storage = MemorySyncStorage()
        val engine = SyncEngine(models, storage, transport, time, "c1")
        engine.start(listOf("w1")); engine.mutate("INSERT", "Task", "t1"); time.advance(50); engine.stop()
        val before = storage.read()
        transport.settle(MutationResult("tx1", syncId = "101"))
        assertEquals(before, storage.read()); assertEquals("disconnected", engine.state)
    }

    @Test fun malformedPaginationFailsInsteadOfLooping() {
        val transport = ScriptedTransport(); bootstrap(transport)
        val engine = SyncEngine(models, MemorySyncStorage(), transport, runtime(), "c1")
        engine.start(listOf("w1")); engine.stop()
        transport.deltaResponses.add(obj("""{"lastSyncId":"100","actions":[],"hasMore":true}"""))
        engine.start(listOf("w1"))
        assertEquals("error", engine.state)
        assertEquals(1, transport.counts["deltaFetchCount"])
    }

    // A malformed action (no model) is not a newer server's: it never re-bootstraps.
    @Test fun badPacketDoesNotAdvanceCheckpointAndDisconnects() {
        val transport = ScriptedTransport(); bootstrap(transport)
        val storage = MemorySyncStorage(); val engine = SyncEngine(models, storage, transport, runtime(), "c1")
        engine.start(listOf("w1")); val before = storage.read()
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"101","action":"I","modelName":"Task","modelId":"t1"},{"syncId":"102","action":"I","modelId":"t2"}]}"""))
        assertEquals(before, storage.read()); assertEquals("error", engine.state)
        assertEquals(1, transport.counts["bootstrapCount"])
    }

    // Regression: an action letter this build predates stopped the engine with an error, so an
    // old client stalled for good against a newer server.
    @Test fun unsupportedActionAppliesNothingKeepsTheCursorAndRebootstraps() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val storage = MemorySyncStorage(); val engine = SyncEngine(models, storage, transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.bootstraps.add(Bootstrap(listOf(obj("""{"model":"Task","id":"t1","fields":{"id":"t1","title":"server","sortOrder":11}}""")), "102"))
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"101","action":"U","modelName":"Task","modelId":"t1","data":{"title":"server"}},{"syncId":"102","action":"X","modelName":"Task","modelId":"t1","data":{"sortOrder":11}}]}"""))
        assertEquals(2, transport.counts["bootstrapCount"])
        assertEquals("syncing", engine.state); assertEquals("102", engine.cursor)
        assertEquals(JsonPrimitive(11), engine.rows().single()["fields"]!!.jsonObject["sortOrder"])

        // The next one backs off, and nothing of its packet lands meanwhile.
        val before = storage.read()
        transport.deliver(obj("""{"lastSyncId":"104","actions":[{"syncId":"103","action":"U","modelName":"Task","modelId":"t1","data":{"title":"lost?"}},{"syncId":"104","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals(before, storage.read()); assertEquals("102", engine.cursor)
        assertEquals(2, transport.counts["bootstrapCount"])
        // Reported until a re-bootstrap converges.
        val reported = assertIs<UnsupportedSyncAction>(engine.lastError)
        assertEquals("X", reported.action); assertEquals("104", reported.syncId)
        transport.bootstraps.add(Bootstrap(listOf(obj("""{"model":"Task","id":"t1","fields":{"id":"t1","title":"later","sortOrder":11}}""")), "104"))
        time.advance(4999); assertEquals(2, transport.counts["bootstrapCount"])
        time.advance(1); assertEquals(3, transport.counts["bootstrapCount"])
        assertEquals("104", engine.cursor); assertEquals("syncing", engine.state)
        engine.stop()
    }

    @Test fun ordinaryPacketsDoNotResetTheUnsupportedActionBackoff() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        repeat(5) { round ->
            val ordinary = 101 + round * 2; val newer = ordinary + 1
            transport.bootstraps.add(Bootstrap(listOf(initialRow), "$newer"))
            transport.deliver(obj("""{"lastSyncId":"$ordinary","actions":[{"syncId":"$ordinary","action":"U","modelName":"Task","modelId":"t1","data":{"title":"w$round"}}]}"""))
            transport.deliver(obj("""{"lastSyncId":"$newer","actions":[{"syncId":"$newer","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        }
        // Only the first unknown action re-bootstrapped at once.
        assertEquals(2, transport.counts["bootstrapCount"])
        engine.stop()
    }

    // Regression: with no lastSyncId the lenient decoder counted a set-aside unknown action's id
    // in the derived watermark, unlike Wire.packet, TypeScript and Swift.
    @Test fun lenientDecodingDerivesTheWatermarkFromDecodedActionsOnly() {
        val withUnsupported = Wire.lenientPacket(obj("""{"actions":[{"syncId":"1","action":"U","modelName":"Task","modelId":"t1"},{"syncId":"2","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals("1", withUnsupported.packet!!.string("lastSyncId"))
        assertEquals(listOf("2"), withUnsupported.unsupported.map { it.syncId })
        val groupChange = obj("""{"actions":[{"syncId":"1","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w2"]}},{"syncId":"2","action":"X","modelName":"Task","modelId":"t2"}]}""")
        assertEquals("1", Wire.lenientPacket(groupChange).packet!!.string("lastSyncId"))
        assertEquals(Wire.packet(groupChange), Wire.lenientPacket(groupChange).packet)
        // A watermark the server sends is still taken verbatim.
        assertEquals("2", Wire.lenientPacket(patch(groupChange, "lastSyncId" to JsonPrimitive("2"))).packet!!.string("lastSyncId"))
    }

    @Test fun unsupportedActionAtOrBelowTheCursorIsStale() {
        val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, runtime(), "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.deliver(obj("""{"lastSyncId":"100","actions":[{"syncId":"99","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"100","action":"X","modelName":"Task","modelId":"t1"},{"syncId":"101","action":"U","modelName":"Task","modelId":"t1","data":{"title":"fresh"}}]}"""))
        assertEquals(1, transport.counts["bootstrapCount"]); assertNull(engine.lastError)
        assertEquals("101", engine.cursor); assertEquals("fresh", engine.rows().single()["fields"]!!.jsonObject.string("title"))
        engine.stop()
    }

    @Test fun anUnsupportedActionWinsOverAMalformedOneInEitherOrder() {
        for (malformedFirst in listOf(true, false)) {
            val transport = ScriptedTransport(); bootstrap(transport)
            val engine = SyncEngine(models, MemorySyncStorage(), transport, runtime(), "c1")
            engine.start(listOf("w1")); transport.socket(true)
            transport.bootstraps.add(Bootstrap(emptyList(), "102"))
            val malformed = """{"syncId":"101","action":"U","modelId":"t1"}"""
            val unsupported = """{"syncId":"102","action":"X","modelName":"Task","modelId":"t1"}"""
            val actions = if (malformedFirst) "$malformed,$unsupported" else "$unsupported,$malformed"
            transport.deliver(obj("""{"lastSyncId":"102","actions":[$actions]}"""))
            assertEquals(2, transport.counts["bootstrapCount"], "malformedFirst=$malformedFirst")
            assertEquals("syncing", engine.state, "malformedFirst=$malformedFirst")
            engine.stop()
        }
    }

    // Regression: a group change reset the unsupported-action backoff (it restarted the engine
    // through stop()), so a server mixing revocations with unknown actions earned an immediate
    // full re-bootstrap each time.
    @Test fun aGroupChangeDoesNotResetTheUnsupportedActionBackoff() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals(2, transport.counts["bootstrapCount"])
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "102"))
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"102","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w1"]}}]}"""))
        assertEquals(3, transport.counts["bootstrapCount"]); assertEquals("syncing", engine.state)
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "103"))
        transport.deliver(obj("""{"lastSyncId":"103","actions":[{"syncId":"103","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        // Still the second strike: it waits 5 s rather than running at once.
        assertEquals(3, transport.counts["bootstrapCount"])
        time.advance(5000); assertEquals(4, transport.counts["bootstrapCount"]); assertEquals("103", engine.cursor)
        engine.stop()
    }

    // Regression: fail() kept the unsupported-action backoff, so an app that called start() again
    // after an error (without stop()) found its first unknown action waiting 5 s. The TypeScript
    // client only begins a new run after reset(), which clears the backoff; match it.
    @Test fun aRestartAfterAnErrorForgetsTheUnsupportedActionBackoff() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals(2, transport.counts["bootstrapCount"]); assertEquals("101", engine.cursor)
        // A malformed action (no model) ends the run with an error.
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"102","action":"U","modelId":"t1"}]}"""))
        assertEquals("error", engine.state)
        engine.start(listOf("w1")); transport.socket(true)
        assertEquals("syncing", engine.state); assertEquals(2, transport.counts["bootstrapCount"])
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "103"))
        transport.deliver(obj("""{"lastSyncId":"103","actions":[{"syncId":"103","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        // A first strike again: it re-bootstraps at once rather than after 5 s.
        assertEquals(3, transport.counts["bootstrapCount"]); assertEquals("103", engine.cursor)
        assertEquals("syncing", engine.state)
        engine.stop()
    }

    // Regression: a failed unsupported-action re-bootstrap stopped the engine with an error, its
    // stream closed and its cursor below the action, so the client stayed stale for good.
    @Test fun aFailedUnsupportedActionRebootstrapRetriesOnTheBackoff() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.errors["bootstrap"] = IOException("offline")
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals(2, transport.counts["bootstrapCount"]); assertEquals("100", engine.cursor)
        assertIs<IOException>(engine.lastError)
        transport.errors["bootstrap"] = IOException("still offline")
        time.advance(5000); assertEquals(3, transport.counts["bootstrapCount"])
        // Each failure is a strike: the next try waits 10 s.
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        time.advance(9999); assertEquals(3, transport.counts["bootstrapCount"])
        time.advance(1); assertEquals(4, transport.counts["bootstrapCount"])
        assertEquals("101", engine.cursor); assertEquals("syncing", engine.state)
        engine.stop()
    }

    @Test fun aGroupChangeBesideAnUnsupportedActionQuarantinesAtOnce() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        // The backoff is armed; a plain unsupported action would now wait 5 s with rows visible.
        transport.deliver(obj("""{"lastSyncId":"103","actions":[{"syncId":"102","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w2"]}},{"syncId":"103","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertTrue(engine.rows().isEmpty())
        assertEquals(JsonPrimitive(true), engine.snapshot().meta["privacyPending"])
        assertEquals(3, transport.counts["bootstrapCount"]); assertEquals("101", engine.cursor)
    }

    @Test fun aFailedGroupChangeRebootstrapRetriesAfterTheTypeScriptDelay() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.errors["bootstrap"] = java.io.IOException("offline")
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w2"]}}]}"""))
        // The failure leaves the engine alive and the rows hidden, not stopped for good.
        assertEquals("offline", engine.state); assertTrue(engine.lastError is java.io.IOException)
        assertTrue(engine.rows().isEmpty()); assertEquals(2, transport.counts["bootstrapCount"])
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        time.advance(GROUP_CHANGE_RETRY_DELAY_MS - 1)
        assertEquals(2, transport.counts["bootstrapCount"]); assertTrue(engine.rows().isEmpty())
        time.advance(1)
        assertEquals(3, transport.counts["bootstrapCount"]); assertEquals("syncing", engine.state)
        assertEquals("t1", engine.rows().single().string("id")); assertEquals("101", engine.cursor)
        assertNull(engine.snapshot().meta["privacyPending"])
    }

    @Test fun aFailedGroupChangeRebootstrapBesideAnUnsupportedActionAlsoRetries() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.errors["bootstrap"] = java.io.IOException("offline")
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"101","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w2"]}},{"syncId":"102","action":"X","modelName":"Task","modelId":"t1"}]}"""))
        assertEquals("offline", engine.state); assertTrue(engine.rows().isEmpty())
        transport.errors["bootstrap"] = java.io.IOException("still offline")
        time.advance(GROUP_CHANGE_RETRY_DELAY_MS)
        // A second failure schedules another retry on the same delay, rows still hidden.
        assertEquals(3, transport.counts["bootstrapCount"]); assertEquals("offline", engine.state); assertTrue(engine.rows().isEmpty())
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "102"))
        time.advance(GROUP_CHANGE_RETRY_DELAY_MS)
        assertEquals(4, transport.counts["bootstrapCount"]); assertEquals("syncing", engine.state)
        assertEquals("t1", engine.rows().single().string("id")); assertEquals("102", engine.cursor)
    }

    @Test fun stopCancelsAPendingGroupChangeRetry() {
        val time = runtime(); val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val storage = MemorySyncStorage()
        val engine = SyncEngine(models, storage, transport, time, "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.errors["bootstrap"] = java.io.IOException("offline")
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"S","modelName":"SyncGroup","modelId":"sync-groups","data":{"subscribedSyncGroups":["w2"]}}]}"""))
        engine.stop()
        transport.bootstraps.add(Bootstrap(listOf(initialRow), "101"))
        time.advance(GROUP_CHANGE_RETRY_DELAY_MS * 4)
        assertEquals(2, transport.counts["bootstrapCount"]); assertEquals("disconnected", engine.state)
        // The quarantine is durable, so the next start still owes the re-bootstrap.
        assertTrue(engine.rows().isEmpty()); assertEquals(JsonPrimitive(true), storage.read().meta["privacyPending"])
    }

    @Test fun aDeltaForAnUnregisteredModelIsSkipped() {
        val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, runtime(), "c1")
        engine.start(listOf("w1")); transport.socket(true)
        transport.deliver(obj("""{"lastSyncId":"102","actions":[{"syncId":"101","action":"I","modelName":"Newer","modelId":"n1","data":{}},{"syncId":"102","action":"U","modelName":"Task","modelId":"t1","data":{"title":"applied"}}]}"""))
        assertEquals("syncing", engine.state); assertEquals("102", engine.cursor)
        assertEquals("applied", engine.rows().single()["fields"]!!.jsonObject.string("title"))
        engine.stop()
    }

    @Test fun cannotAccidentallyReuseAnotherClientsStore() {
        val transport = ScriptedTransport(); bootstrap(transport)
        val storage = MemorySyncStorage(); val engine = SyncEngine(models, storage, transport, runtime(), "account-a-client")
        engine.start(listOf("w1")); engine.stop()
        assertFails { SyncEngine(models, storage, ScriptedTransport(), runtime(), "account-b-client").start(listOf("w1")) }
    }

    @Test fun utf8CodepointSplitAcrossByteReadsSurvives() {
        val bytes = "{\"title\":\"café 🐻\"}\n".toByteArray()
        val stream = object : java.io.InputStream() {
            var index = 0
            override fun read() = if (index < bytes.size) bytes[index++].toInt() and 255 else -1
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int { val value = read(); if (value == -1) return -1; buffer[offset] = value.toByte(); return 1 }
        }
        assertEquals(listOf("{\"title\":\"café 🐻\"}"), Wire.ndjsonLines(stream.reader(Charsets.UTF_8)).toList())
    }

    @Test fun corruptCheckpointShapeDoesNotBecomeAnEmptyStore() {
        val file = directory.resolve("corrupt.json")
        java.nio.file.Files.writeString(file, """{"rows":"corrupt","outbox":[],"meta":{}}""")
        assertFails { FileSyncStorage(file).read() }
    }

    @Test fun sameFieldConflictDropsWholePendingMutation() {
        val transport = ScriptedTransport(); bootstrap(transport, listOf(initialRow))
        val engine = SyncEngine(models, MemorySyncStorage(), transport, runtime("tx1"), "c1")
        engine.start(listOf("w1")); engine.mutate("UPDATE", "Task", "t1", obj("""{"title":"local","sortOrder":20}"""))
        transport.deliver(obj("""{"lastSyncId":"101","actions":[{"syncId":"101","action":"U","modelName":"Task","modelId":"t1","clientId":"other","data":{"title":"remote"}}]}"""))
        assertTrue(engine.snapshot().outbox.isEmpty())
        assertEquals(JsonPrimitive(10), engine.rows().single()["fields"]!!.jsonObject["sortOrder"])
        engine.stop()
    }
}
