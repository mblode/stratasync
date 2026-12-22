package dev.stratasync

import kotlinx.serialization.json.*
import java.security.MessageDigest

/** Adapters deliver callbacks once; the engine fences late responses after stop/restart. */
interface SyncTransport {
    fun bootstrap(groups: List<String>, complete: (Result<Bootstrap>) -> Unit)
    fun deltas(cursor: String, complete: (Result<JsonObject>) -> Unit)
    fun mutate(clientId: String, transactions: List<JsonObject>, complete: (Result<List<MutationResult>>) -> Unit)
    fun subscribe(cursor: String, groups: List<String>, onPacket: (JsonObject) -> Unit, onConnection: (Boolean) -> Unit): Cancellation
}
data class Bootstrap(val rows: List<JsonObject>, val lastSyncId: String, val authorizedGroups: List<String>? = null)
data class MutationResult(val clientTxId: String, val syncId: String? = null, val error: String? = null)
class BootstrapRequired : Exception("Server requires a new snapshot")

/**
 * Backoff for the re-bootstrap an action this client predates forces. Each one is a full
 * download, so it is rate-limited by time, not by how many packets applied in between: the
 * first runs at once, each further one waits 5 s doubling to 5 min, and only ten minutes
 * without such an action reset it (twice the max wait, so a server that keeps sending one
 * never earns an immediate re-bootstrap again). Matches the TypeScript client.
 */
internal const val UNSUPPORTED_ACTION_RETRY_BASE_MS = 5_000L
internal const val UNSUPPORTED_ACTION_RETRY_MAX_MS = 300_000L
internal const val UNSUPPORTED_ACTION_QUIET_RESET_MS = 2 * UNSUPPORTED_ACTION_RETRY_MAX_MS
/**
 * Wait before retrying a failed group-change re-bootstrap. The rows stay hidden until one lands,
 * so it keeps trying while the run is alive. Matches the TypeScript client's
 * GROUP_CHANGE_RETRY_DELAY_MS.
 */
internal const val GROUP_CHANGE_RETRY_DELAY_MS = 5_000L
class AuthenticationRequired : Exception("Authentication required")

/**
 * Model-agnostic local-first engine. Public calls and callbacks are serialized by this monitor.
 * The storage checkpoint is the source of truth; visible rows are base + pending overlays.
 * Network adapters must return promptly and perform I/O outside the caller's thread.
 */
class SyncEngine(
    private val models: List<JsonObject>,
    private val storage: SyncStorage,
    private val transport: SyncTransport,
    private val runtime: SyncRuntime,
    private val clientId: String,
    private val canReplayAbsentInsert: (JsonObject, Bootstrap) -> Boolean = { _, _ -> false },
) {
    private var checkpoint = storage.read()
    private var privacyHidden = checkpoint.meta["privacyPending"] == JsonPrimitive(true)
    private var active = false
    private var generation = 0L
    private var groups = emptyList<String>()
    private var subscription: Cancellation? = null
    private var batchTimer: Cancellation? = null
    private var retryTimer: Cancellation? = null
    private var catchingUp = false
    private var sending = false
    private var seenOpen = false
    private var retryAttempt = 0
    /** Bumped whenever the live stream is replaced or closed; fences its late packets. */
    private var streamEpoch = 0L
    private var unsupportedTimer: Cancellation? = null
    /** Retries a failed re-bootstrap that a group change (or a pending quarantine) owes. */
    private var groupChangeRetryTimer: Cancellation? = null
    /** An unsupported-action re-bootstrap is running; a failure retries it on the backoff. */
    private var unsupportedBootstrapInFlight = false
    private var unsupportedStrikes = 0
    private var lastUnsupportedAt: Long? = null
    private val buffered = mutableListOf<JsonObject>()
    private val modelNames = models.map { it.string("name") }.toSet()
    private val schemaHash = MessageDigest.getInstance("SHA-256").digest(canonical(JsonArray(models)).toByteArray()).joinToString("") { "%02x".format(it) }
    @Volatile var state: String = "disconnected"; private set
    @Volatile var lastError: Throwable? = null; private set
    val cursor: String @Synchronized get() = checkpoint.meta.optionalString("lastSyncId") ?: "0"
    @Synchronized fun snapshot(): Checkpoint = checkpoint
    @Synchronized fun rows(): List<JsonObject> {
        if (privacyHidden) return emptyList()
        var rows = checkpoint.rows
        for (tx in checkpoint.outbox.filter { it.optionalString("status") != "withheld" }) rows = apply(rows, tx.string("model"), tx.string("modelId"), Wire.mutationCode(tx.string("action")), tx["payload"]!!.jsonObject)
        return rows
    }

    @Synchronized fun start(groups: List<String>, freshSnapshot: Boolean = false) {
        if (active) { require(this.groups == groups) { "Stop before changing sync groups" }; return }
        checkpoint = storage.read()
        val storedClient = checkpoint.meta.optionalString("clientId")
        require(storedClient == null || storedClient == clientId) { "Storage belongs to a different client; use an account-scoped store and stable client ID" }
        active = true; generation++; this.groups = groups.toList(); state = "connecting"; lastError = null
        val storedGroups = checkpoint.meta.array("subscribedGroups").map { it.jsonPrimitive.content }
        privacyHidden = checkpoint.meta["privacyPending"] == JsonPrimitive(true)
        val needsBootstrap = freshSnapshot || privacyHidden || checkpoint.meta["bootstrapComplete"] != JsonPrimitive(true) || checkpoint.meta.optionalString("schemaHash") != schemaHash || storedGroups.toSet() != groups.toSet()
        // A process can die after send but before ack. Reuse the same idempotency keys.
        persist(checkpoint.copy(outbox = checkpoint.outbox.map { tx -> if (tx.optionalString("syncId") == null && tx.optionalString("status") != "withheld") patch(tx, "status" to JsonPrimitive("pending")) else tx }))
        if (needsBootstrap) {
            if (checkpoint.meta["bootstrapComplete"] == JsonPrimitive(true)) quarantine()
            bootstrap()
        } else catchUp { connect() }
    }

    /** Polling adapters may request catch-up; at most one fetch is active. */
    @Synchronized fun refresh() { if (active && !catchingUp) catchUp { flush() } }

    /** Ends the run and, as the TypeScript client's reset does, forgets the unsupported-action backoff. */
    @Synchronized fun stop() {
        halt()
        forgetUnsupportedBackoff()
    }

    /**
     * Ends the run's callbacks and timers. Unlike [stop] it keeps the unsupported-action backoff:
     * a group change restarts the run in place and must not hand a server that keeps sending
     * unknown actions a fresh immediate re-bootstrap. Only [stop], [fail] (which ends the run for
     * good, so the app's next [start] is a fresh run) or ten quiet minutes reset it.
     */
    private fun halt() {
        active = false; generation++; subscription?.cancel(); subscription = null
        batchTimer?.cancel(); batchTimer = null; retryTimer?.cancel(); retryTimer = null
        unsupportedTimer?.cancel(); unsupportedTimer = null; unsupportedBootstrapInFlight = false
        groupChangeRetryTimer?.cancel(); groupChangeRetryTimer = null
        catchingUp = false; sending = false; seenOpen = false; buffered.clear(); state = "disconnected"
    }

    @Synchronized fun mutate(action: String, model: String, id: String, payload: JsonObject = JsonObject(emptyMap())): String {
        check(!privacyHidden) { "Access reconciliation is pending" }
        require(model in modelNames) { "Unregistered model: $model" }
        val code = Wire.mutationCode(action)
        val current = rows().find { it.string("model") == model && it.string("id") == id }
        require((code == "I") == (current == null)) { "INSERT requires an absent row; other actions require an existing row" }
        require(payload["id"] == null || payload["id"] == JsonPrimitive(id)) { "A mutation cannot change row identity" }
        val fields = when (code) {
            "A" -> patch(payload, "archivedAt" to JsonPrimitive(runtime.now()))
            "V" -> patch(payload, "archivedAt" to JsonNull)
            else -> payload
        }
        val txId = runtime.transactionId()
        require(checkpoint.outbox.none { it.string("clientTxId") == txId }) { "Duplicate transaction ID" }
        val tx = buildJsonObject {
            put("clientTxId", txId); put("action", action); put("model", model); put("modelId", id)
            put("payload", fields); put("status", "pending"); put("createdAt", runtime.now())
        }
        // Never publish an optimistic row before its outbox entry is durable.
        persist(checkpoint.copy(outbox = checkpoint.outbox + tx))
        batchTimer?.cancel()
        val epoch = generation
        batchTimer = runtime.schedule(50) { synchronized(this) { if (active && epoch == generation) flush() } }
        return txId
    }

    private fun bootstrap() {
        state = "bootstrapping"; catchingUp = true
        val epoch = generation
        transport.bootstrap(groups) { result -> synchronized(this) {
            if (!active || epoch != generation) return@synchronized
            result.fold(onSuccess = { response ->
                try {
                    Wire.syncId(JsonPrimitive(response.lastSyncId))
                    for (row in response.rows) { require(row.string("model") in modelNames); row.string("id"); row["fields"]!!.jsonObject }
                    val meta = buildJsonObject {
                        put("clientId", clientId); put("lastSyncId", response.lastSyncId); put("firstSyncId", response.lastSyncId)
                        response.authorizedGroups?.let { put("authorizedGroups", JsonArray(it.map(::JsonPrimitive))) }
                        put("schemaHash", schemaHash); put("bootstrapComplete", true); put("subscribedGroups", JsonArray(groups.map(::JsonPrimitive)))
                    }
                    val outbox = if (privacyHidden) checkpoint.outbox.map { tx ->
                        val present = response.rows.any { it.string("model") == tx.string("model") && it.string("id") == tx.string("modelId") }
                        val authorizedInsert = tx.string("action") == "INSERT" && canReplayAbsentInsert(tx, response)
                        patch(tx, "status" to JsonPrimitive(if (present || authorizedInsert) "pending" else "withheld"))
                    } else checkpoint.outbox
                    persist(Checkpoint(response.rows, outbox, meta))
                    privacyHidden = false; unsupportedBootstrapInFlight = false
                    catchingUp = false; retryAttempt = 0; state = "syncing"; lastError = null
                    if (drain() && active && epoch == generation) { connect(); flush() }
                } catch (error: Throwable) { bootstrapFailed(error) }
            }, onFailure = { bootstrapFailed(it) })
        } }
    }

    /**
     * A re-bootstrap an unsupported action forced has nothing else to fall back on: the stream is
     * closed and the cursor sits below the action, so stopping here would leave the client stale
     * for good. Retry it on the unsupported-action backoff instead. A re-bootstrap a group change
     * owes is retried too, after [GROUP_CHANGE_RETRY_DELAY_MS], with the rows still hidden: the
     * quarantine only lifts when one lands. Any other failed bootstrap stops the engine, as before.
     */
    private fun bootstrapFailed(error: Throwable) {
        if (error is AuthenticationRequired) { fail(error); return }
        if (privacyHidden) { groupChangeBootstrapFailed(error); return }
        if (!unsupportedBootstrapInFlight) { fail(error); return }
        unsupportedBootstrapInFlight = false
        catchingUp = false; buffered.clear()
        lastError = error; state = "offline"
        scheduleUnsupportedBootstrap()
    }

    private fun connect() {
        subscription?.cancel(); seenOpen = false
        val epoch = generation
        val stream = ++streamEpoch
        subscription = transport.subscribe(cursor, groups, { packet -> synchronized(this) {
            if (active && epoch == generation && stream == streamEpoch) {
                try { if (catchingUp) buffered.add(packet) else receive(packet) } catch (error: Throwable) { fail(error) }
            }
        } }, { connected -> synchronized(this) {
            if (active && epoch == generation && connected) {
                if (seenOpen) catchUp { connect(); flush() } else { seenOpen = true; flush() }
            }
        } })
    }

    private fun catchUp(after: () -> Unit) {
        if (catchingUp) return
        catchingUp = true
        val epoch = generation
        val requestedCursor = cursor
        transport.deltas(cursor) { result -> synchronized(this) {
            if (!active || epoch != generation) return@synchronized
            result.fold(onSuccess = { packet ->
                try {
                    if (packet["hasMore"] == JsonPrimitive(true)) {
                        val watermark = Wire.syncId(packet["lastSyncId"])
                        require(Wire.compareIds(watermark, requestedCursor) > 0) { "Paginated delta response did not advance cursor" }
                    }
                    if (!receive(packet)) return@synchronized
                    if (!active || epoch != generation) return@synchronized
                    catchingUp = false
                    if (packet["hasMore"] == JsonPrimitive(true)) catchUp(after) else {
                        retryAttempt = 0; lastError = null; state = "syncing"
                        if (drain() && active && epoch == generation) after()
                    }
                } catch (error: Throwable) { fail(error) }
            }, onFailure = { error ->
                catchingUp = false
                when (error) {
                    is BootstrapRequired -> { quarantine(); bootstrap() }
                    is AuthenticationRequired -> fail(error)
                    else -> {
                        lastError = error; state = "offline"
                        retryTimer?.cancel()
                        val delay = minOf(300L shl minOf(retryAttempt++, 6), 30000)
                        retryTimer = runtime.schedule(delay) { synchronized(this) { if (active && epoch == generation) catchUp(after) } }
                    }
                }
            })
        } }
    }

    /** False when a packet forced an unsupported-action re-bootstrap; the rest is dropped. */
    private fun drain(): Boolean {
        val packets = buffered.toList(); buffered.clear()
        for (packet in packets) if (!receive(packet)) return false
        return true
    }

    /**
     * Applies one packet. Returns false, having applied none of it, when it holds an action this
     * client predates above the cursor: the stream is then closed and a re-bootstrap is owed.
     */
    private fun receive(raw: JsonObject): Boolean {
        val decoded = Wire.lenientPacket(raw)
        // A group change wins over an action this client predates in the same packet: it may
        // revoke access, so the rows go into quarantine now rather than after an unsupported-action
        // backoff, and the re-bootstrap it forces carries the unknown action's effect as rows.
        // Like the decoder, a malformed action keeps the unsupported one in charge.
        val groupChange = decoded.malformed == null && decoded.packet?.array("actions")?.any { it.jsonObject.string("action") in setOf("G", "S") } == true
        if (groupChange) {
            if (decoded.unsupported.isNotEmpty()) lastError = decoded.unsupported.first()
            // Fence old callbacks before acquiring a replacement snapshot. The durable latch
            // survives process death; retained outbox entries must be re-authorized by presence.
            halt(); active = true; quarantine(); bootstrap(); return true
        }
        // Judged after stale ids are set aside, as the TypeScript client does: a leftover frame
        // below the cursor must not force a re-bootstrap. An unsupported action wins over a
        // malformed one wherever each sits in the packet.
        val unsupported = decoded.unsupported.firstOrNull { Wire.compareIds(it.syncId, cursor) > 0 }
        if (unsupported != null) { unsupportedAction(unsupported); return false }
        decoded.malformed?.let { throw it }
        val packet = requireNotNull(decoded.packet) { "Invalid delta packet" }
        if (privacyHidden) return true
        var base = checkpoint.rows
        var outbox = checkpoint.outbox
        var nextCursor = cursor
        val before = cursor
        for (action in packet.array("actions").map { it.jsonObject }.sortedWith { a, b -> Wire.compareIds(a.string("id"), b.string("id")) }) {
            val syncId = action.string("id")
            if (Wire.compareIds(syncId, before) <= 0) continue
            val model = action.string("modelName"); val id = action.string("modelId"); val code = action.string("action")
            if (code == "C") { if (Wire.compareIds(syncId, nextCursor) > 0) nextCursor = syncId; continue }
            require(code in setOf("I", "U", "D", "A", "V")) { "Extension action $code requires an adapter capability not yet implemented" }
            // A model this build does not register (a newer schema) is skipped, not fatal.
            if (model !in modelNames) { if (Wire.compareIds(syncId, nextCursor) > 0) nextCursor = syncId; continue }
            val data = action["data"]!!.jsonObject
            val ownTx = if (action.optionalString("clientId") == clientId) action.optionalString("clientTxId") else null
            outbox = outbox.filterNot { tx ->
                if (ownTx != null && tx.string("clientTxId") == ownTx) true
                else if (tx.string("model") != model || tx.string("modelId") != id || action.optionalString("clientId") == clientId) false
                // Every write stamps updatedAt, so two edits to one row always share it. Counting it
                // would drop the pending edit even when the two touch different fields.
                else code == "D" || code == "I" || tx.string("action") == "DELETE" ||
                    tx["payload"]!!.jsonObject.keys.any { it != "updatedAt" && it in data.keys }
            }
            base = apply(base, model, id, code, data)
            if (Wire.compareIds(syncId, nextCursor) > 0) nextCursor = syncId
        }
        val watermark = packet.string("lastSyncId")
        if (Wire.compareIds(watermark, nextCursor) > 0) nextCursor = watermark
        outbox = outbox.filterNot { tx -> tx.optionalString("syncId")?.let { Wire.compareIds(it, nextCursor) <= 0 } ?: false }
        persist(checkpoint.copy(rows = base, outbox = outbox, meta = patch(checkpoint.meta, "lastSyncId" to JsonPrimitive(nextCursor))))
        return true
    }

    /**
     * A packet held an action this client predates (a newer server). None of it was applied and
     * the cursor did not move, so nothing is lost yet; but skipping it would let the next packet
     * carry the cursor past it for good. Close the stream, report why, and re-bootstrap: a
     * bootstrap returns rows, not actions, so the client converges without understanding it.
     */
    private fun unsupportedAction(error: UnsupportedSyncAction) {
        subscription?.cancel(); subscription = null; streamEpoch++
        buffered.clear()
        lastError = error
        // One re-bootstrap at a time: the one already pending or running converges this action
        // too, so the same action seen twice (live stream and catch-up) is one strike, not two.
        // So does a group-change re-bootstrap, which also keeps its quarantine.
        // A running bootstrap owns catchingUp.
        if (unsupportedBootstrapInFlight || privacyHidden) return
        catchingUp = false
        if (unsupportedTimer == null) scheduleUnsupportedBootstrap()
    }

    private fun groupChangeBootstrapFailed(error: Throwable) {
        unsupportedBootstrapInFlight = false
        catchingUp = false; buffered.clear()
        lastError = error; state = "offline"
        groupChangeRetryTimer?.cancel()
        val epoch = generation
        groupChangeRetryTimer = runtime.schedule(GROUP_CHANGE_RETRY_DELAY_MS) { synchronized(this) {
            groupChangeRetryTimer = null
            if (active && epoch == generation && privacyHidden) bootstrap()
        } }
    }

    private fun scheduleUnsupportedBootstrap() {
        val now = runtime.now()
        if (lastUnsupportedAt?.let { now - it >= UNSUPPORTED_ACTION_QUIET_RESET_MS } == true) unsupportedStrikes = 0
        lastUnsupportedAt = now
        val strikes = unsupportedStrikes++
        if (strikes == 0) { unsupportedBootstrapInFlight = true; bootstrap(); return }
        val wait = minOf(UNSUPPORTED_ACTION_RETRY_BASE_MS shl minOf(strikes - 1, 16), UNSUPPORTED_ACTION_RETRY_MAX_MS)
        val epoch = generation
        unsupportedTimer = runtime.schedule(wait) { synchronized(this) {
            unsupportedTimer = null
            if (active && epoch == generation) { unsupportedBootstrapInFlight = true; bootstrap() }
        } }
    }

    private fun flush() {
        if (!active || sending || catchingUp || privacyHidden) return
        val pending = checkpoint.outbox.filter { it.optionalString("status") == "pending" }.take(100)
        if (pending.isEmpty()) return
        val ids = pending.map { it.string("clientTxId") }.toSet()
        persist(checkpoint.copy(outbox = checkpoint.outbox.map { if (it.string("clientTxId") in ids) patch(it, "status" to JsonPrimitive("inflight")) else it }))
        sending = true
        val epoch = generation
        transport.mutate(clientId, pending) { result -> synchronized(this) {
            if (!active || epoch != generation) return@synchronized
            sending = false
            try {
                result.fold(onSuccess = { results ->
                    val responses = results.associateBy { it.clientTxId }
                    require(responses.size == results.size && responses.keys == ids) { "Mutation response must identify every sent transaction exactly once" }
                    var next = checkpoint.outbox
                    for (response in results) {
                        if (response.error != null) { lastError = IllegalStateException(response.error); next = next.filterNot { it.string("clientTxId") == response.clientTxId } }
                        else {
                            val acknowledged = Wire.syncId(response.syncId?.let(::JsonPrimitive))
                            next = next.mapNotNull { tx ->
                                if (tx.string("clientTxId") != response.clientTxId) tx
                                else if (Wire.compareIds(acknowledged, cursor) <= 0) null
                                else patch(tx, "syncId" to JsonPrimitive(acknowledged))
                            }
                        }
                    }
                    persist(checkpoint.copy(outbox = next)); flush()
                }, onFailure = { error ->
                    persist(checkpoint.copy(outbox = checkpoint.outbox.map { if (it.string("clientTxId") in ids) patch(it, "status" to JsonPrimitive("pending")) else it }))
                    lastError = error
                    if (error is AuthenticationRequired) fail(error) else {
                        runtime.schedule(1000) { synchronized(this) { if (active && epoch == generation) flush() } }
                    }
                })
            } catch (error: Throwable) { fail(error) }
        } }
    }
    private fun quarantine() {
        // Hide immediately even if disk fails. A host must gate cached data on fresh validation
        // when reopening after a storage error (start(..., freshSnapshot = true)).
        privacyHidden = true
        persist(checkpoint.copy(meta = patch(checkpoint.meta, "privacyPending" to JsonPrimitive(true))))
    }
    /**
     * Ends the run with an error. The app must call [start] again, and that is a fresh run, as
     * after [stop]: the TypeScript client only begins a new run after its reset(), which also
     * clears the backoff. Keeping the strikes here made the first unknown action after such a
     * restart wait on a backoff the app never saw.
     */
    private fun fail(error: Throwable) { halt(); forgetUnsupportedBackoff(); lastError = error; state = "error" }
    private fun forgetUnsupportedBackoff() { unsupportedStrikes = 0; lastUnsupportedAt = null }
    private fun persist(next: Checkpoint) { storage.commit(next); checkpoint = next }
    private fun apply(rows: List<JsonObject>, model: String, id: String, code: String, data: JsonObject): List<JsonObject> {
        val index = rows.indexOfFirst { it.string("model") == model && it.string("id") == id }
        if (code == "D") return rows.filterIndexed { i, _ -> i != index }
        if (index < 0 && code != "I") return rows
        val old = if (index >= 0 && code != "I") rows[index]["fields"]!!.jsonObject else JsonObject(emptyMap())
        val fields = patch(JsonObject(old + data), "id" to JsonPrimitive(id))
        val row = buildJsonObject { put("model", model); put("id", id); put("fields", fields) }
        return if (index < 0) rows + row else rows.mapIndexed { i, existing -> if (i == index) row else existing }
    }
}
internal fun patch(obj: JsonObject, vararg values: Pair<String, JsonElement>) = JsonObject(obj + values.toMap())
internal fun canonical(value: JsonElement): String = when (value) {
    is JsonObject -> value.toSortedMap().entries.joinToString(",", "{", "}") { JsonPrimitive(it.key).toString() + ":" + canonical(it.value) }
    is JsonArray -> value.joinToString(",", "[", "]", transform = ::canonical)
    else -> value.toString()
}
