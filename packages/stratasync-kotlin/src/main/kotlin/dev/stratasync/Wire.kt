package dev.stratasync

import kotlinx.serialization.json.*
import java.time.Instant
import java.time.format.DateTimeFormatterBuilder

/**
 * A well-formed action whose letter this build predates (a newer server). Unlike a malformed
 * action it is not garbage to skip: a client applies none of its packet, keeps its cursor and
 * re-bootstraps, since a bootstrap returns rows rather than actions.
 */
class UnsupportedSyncAction(val action: String, val syncId: String, val modelName: String, val modelId: String) :
    Exception("Unknown action: $action ($modelName:$modelId at sync id $syncId). This client predates it: apply none of the packet, keep the cursor and re-bootstrap.")

/** Strict wire decoding. Sync cursors never pass through a floating-point number. */
object Wire {
    fun syncId(raw: JsonElement?): String {
        val value = raw as? JsonPrimitive
        require(value != null && value.isString && value.content.matches(Regex("[0-9]+"))) { "Expected decimal string sync ID: $raw" }
        return value.content
    }
    fun compareIds(left: String, right: String): Int {
        syncId(JsonPrimitive(left)); syncId(JsonPrimitive(right))
        val a = left.trimStart('0').ifEmpty { "0" }
        val b = right.trimStart('0').ifEmpty { "0" }
        return if (a.length == b.length) a.compareTo(b).sign() else a.length.compareTo(b.length).sign()
    }
    private fun Int.sign() = when { this < 0 -> -1; this > 0 -> 1; else -> 0 }
    fun mutationCode(name: String): String = when (name) {
        "INSERT" -> "I"; "UPDATE" -> "U"; "DELETE" -> "D"; "ARCHIVE" -> "A"; "UNARCHIVE" -> "V"
        else -> error("Unsupported mutation action: $name")
    }
    private val actionCodes = setOf("I", "U", "D", "A", "V", "C", "G", "S")
    fun action(raw: JsonElement): JsonObject {
        val obj = raw.jsonObject
        val id = syncId(obj["syncId"].takeUnless { it == JsonNull } ?: obj["id"])
        val modelName = obj.string("modelName"); val modelId = obj.string("modelId")
        val code = obj.string("action")
        if (code !in actionCodes) {
            // Only an otherwise well-formed action reads as a newer server's; anything else is garbage.
            require(code.isNotEmpty() && modelName.isNotEmpty() && modelId.isNotEmpty() && compareIds(id, "0") > 0) { "Malformed log action: $code" }
            throw UnsupportedSyncAction(code, id, modelName, modelId)
        }
        return buildJsonObject {
            put("id", id)
            put("action", code)
            put("modelName", modelName); put("modelId", modelId)
            put("data", obj["data"] as? JsonObject ?: JsonObject(emptyMap()))
            for (key in listOf("clientId", "clientTxId", "groupId")) obj.optionalString(key)?.let { put(key, it) }
            (obj["groups"] as? JsonArray)?.let { put("groups", strings(it)) }
            val created = obj["createdAt"] as? JsonPrimitive
            if (created != null && created != JsonNull) {
                val instant = runCatching { if (created.isString) Instant.parse(created.content) else Instant.ofEpochMilli(created.long) }.getOrNull()
                if (instant != null) put("createdAt", DateTimeFormatterBuilder().appendInstant(3).toFormatter().format(instant))
            }
        }
    }
    fun packet(raw: JsonElement): JsonObject? = decodePacket(raw, lenient = false).packet

    /**
     * A packet whose action failures are returned rather than thrown, so a caller can judge each
     * against its cursor: `packet` holds the actions that decoded.
     */
    internal class LenientPacket(val packet: JsonObject?, val unsupported: List<UnsupportedSyncAction>, val malformed: Throwable?)
    internal fun lenientPacket(raw: JsonElement): LenientPacket = decodePacket(raw, lenient = true)

    private fun decodePacket(raw: JsonElement, lenient: Boolean): LenientPacket {
        val obj = raw as? JsonObject
        if (obj?.optionalString("type") == "delta") return decodePacket(obj["packet"] ?: JsonNull, lenient)
        val rawActions = when {
            raw is JsonArray -> raw
            obj?.get("actions") is JsonArray -> obj["actions"]!!.jsonArray
            obj?.get("action") != null -> JsonArray(listOf(obj))
            else -> return LenientPacket(null, emptyList(), null)
        }
        val decoded = if (lenient) decode(rawActions) else Decoded(actions(rawActions), emptyList(), null)
        val actions = decoded.actions
        val unsupported = decoded.unsupported
        // Derived from the decoded actions only, as the strict decoder, TypeScript and Swift do: an
        // action this build set aside (a newer server's) must not count toward the watermark.
        val maximum = actions.map { it.string("id") }.maxWithOrNull(::compareIds) ?: "0"
        val lastSyncId = try { obj?.get("lastSyncId")?.let(::syncId) ?: maximum } catch (error: Exception) {
            if (lenient) return LenientPacket(null, unsupported, error) else throw error
        }
        return buildJsonObject {
            put("actions", JsonArray(actions))
            put("lastSyncId", lastSyncId)
            (obj?.get("hasMore") as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull?.let { put("hasMore", it) }
        }.let { LenientPacket(it, unsupported, decoded.malformed) }
    }
    /**
     * Decodes every object member. Which failure a packet raises does not depend on where each
     * action sits: an action this build predates wins over a malformed one, because dropping the
     * packet as garbage is what loses data, while failing on it costs only a re-bootstrap.
     * One exception: beside a group change (G or S) and no malformed action, the unsupported
     * actions are dropped instead. The client must quarantine on the group change first, and the
     * re-bootstrap that change forces carries their effect as rows.
     */
    private fun actions(raw: JsonArray): List<JsonObject> {
        val decoded = decode(raw)
        val groupChange = decoded.malformed == null && decoded.actions.any { it.string("action") in setOf("G", "S") }
        if (!groupChange) decoded.unsupported.firstOrNull()?.let { throw it }
        decoded.malformed?.let { throw it }
        return decoded.actions
    }
    internal class Decoded(val actions: List<JsonObject>, val unsupported: List<UnsupportedSyncAction>, val malformed: Throwable?)
    internal fun decode(raw: JsonArray): Decoded {
        val actions = mutableListOf<JsonObject>(); val unsupported = mutableListOf<UnsupportedSyncAction>(); var malformed: Throwable? = null
        for (item in raw.filterIsInstance<JsonObject>()) {
            try { actions += action(item) } catch (error: UnsupportedSyncAction) { unsupported += error } catch (error: Exception) { if (malformed == null) malformed = error }
        }
        return Decoded(actions, unsupported, malformed)
    }
    fun bootstrapLine(line: String): JsonElement {
        val clean = line.trim()
        if (clean.isEmpty()) return JsonNull
        val prefix = clean.startsWith("_metadata_=")
        val obj = Json.parseToJsonElement(if (prefix) clean.removePrefix("_metadata_=") else clean).jsonObject
        if (obj.optionalString("type") == "error") error(obj.optionalString("message") ?: "Bootstrap error")
        if (obj.optionalString("type") == "end") return buildJsonObject {
            put("type", "end"); obj["rowCount"]?.let { put("rowCount", it) }
        }
        obj.optionalString("__class")?.let { model ->
            return buildJsonObject { put("type", "row"); put("row", buildJsonObject {
                put("modelName", model); put("data", JsonObject(obj - "__class"))
            }) }
        }
        val meta = (obj["_metadata_"] as? JsonObject) ?: obj
        require(prefix || obj["_metadata_"] is JsonObject || listOf("lastSyncId", "subscribedSyncGroups", "returnedModelsCount").any { it in obj }) { "Unrecognized bootstrap line" }
        return buildJsonObject {
            put("type", "meta"); put("metadata", buildJsonObject {
                put("raw", meta)
                put("subscribedSyncGroups", strings(meta["subscribedSyncGroups"] as? JsonArray ?: JsonArray(emptyList())))
                meta["lastSyncId"]?.let { put("lastSyncId", syncId(it)) }
                for (key in listOf("databaseVersion", "schemaHash", "returnedModelsCount")) meta[key]?.let { put(key, it) }
            })
        }
    }
    /** The Reader decoder handles UTF-8 codepoints split across network byte chunks. */
    fun ndjsonLines(reader: java.io.Reader): Sequence<String> = reader.buffered().lineSequence().map(String::trim).filter(String::isNotEmpty)
    private fun strings(array: JsonArray) = JsonArray(array.filter { it is JsonPrimitive && it.isString })
}

internal fun JsonObject.optionalString(key: String): String? = (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content
internal fun JsonObject.string(key: String): String = requireNotNull(optionalString(key)) { "Missing string $key" }
internal fun JsonObject.array(key: String): JsonArray = get(key) as? JsonArray ?: JsonArray(emptyList())
