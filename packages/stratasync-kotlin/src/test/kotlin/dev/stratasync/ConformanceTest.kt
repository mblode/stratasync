package dev.stratasync

import kotlinx.serialization.json.*
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import org.junit.jupiter.api.Test
import kotlin.test.*
import java.nio.file.Path
import kotlin.io.path.*

class ConformanceTest {
    private val corpus = Path.of(System.getProperty("stratasync.corpus"))
    private val clientVectors = setOf("parse-sync-id", "compare-sync-id", "parse-sync-action", "parse-delta-packet", "parse-bootstrap-line", "read-ndjson-lines", "map-graphql-action")
    private val excludedVectors = mapOf(
        "build-insert-data" to "Server field-spec encoder, not a client operation",
        "build-update-data" to "Server field-spec encoder, not a client operation",
        "serialize-sync-data" to "Server record serializer",
        "parse-sync-action-output" to "Server action output validation",
        "parse-temporal-input" to "Server field-spec temporal decoder",
        "compute-schema-hash" to "Client-local hash; Kotlin hashes its own registered decoding schema, never compared with a TS hash",
    )
    @Test fun everyVectorIsAccountedFor() {
        assertEquals(corpus.resolve("vectors").listDirectoryEntries("*.json").map { it.nameWithoutExtension }.toSet(), clientVectors + excludedVectors.keys)
        assertTrue(excludedVectors.values.all { it.isNotBlank() })
    }
    @TestFactory fun vectors(): List<DynamicTest> = clientVectors.sorted().flatMap { name ->
        val vector = Json.parseToJsonElement(corpus.resolve("vectors/$name.json").readText()).jsonObject
        vector.array("cases").map { raw ->
            val case = raw.jsonObject
            DynamicTest.dynamicTest("$name: ${case.string("name")}") {
                val input = case.array("input")
                fun evaluate(): JsonElement = when (name) {
                    "parse-sync-id" -> JsonPrimitive(Wire.syncId(input.firstOrNull()))
                    "compare-sync-id" -> JsonPrimitive(Wire.compareIds(input[0].jsonPrimitive.content, input[1].jsonPrimitive.content))
                    "map-graphql-action" -> JsonPrimitive(Wire.mutationCode(input[0].jsonPrimitive.content))
                    "parse-sync-action" -> Wire.action(input[0])
                    "parse-delta-packet" -> Wire.packet(input[0]) ?: JsonNull
                    "parse-bootstrap-line" -> Wire.bootstrapLine(input[0].jsonPrimitive.content)
                    "read-ndjson-lines" -> JsonArray(Wire.ndjsonLines(input[0].jsonArray.joinToString("") { it.jsonPrimitive.content }.reader()).map(::JsonPrimitive).toList())
                    else -> error("Unwired vector $name")
                }
                if (case["throws"] == JsonPrimitive(true)) {
                    val error = assertFails { evaluate() }
                    // An action this build predates re-bootstraps; a malformed one never does.
                    case.optionalString("error")?.let { assertEquals(it, if (error is UnsupportedSyncAction) "unsupportedAction" else "malformed", error.toString()) }
                } else assertEquals(case["expected"], evaluate())
            }
        }
    }
    /**
     * The live stream decodes with `Wire.lenientPacket`, not `Wire.packet`, so the same vectors run
     * through it too. Where the strict decoder returns a packet, the lenient one must return the
     * same packet (actions and derived watermark) with no malformed action; the only unsupported
     * actions it may set aside are ones a group change in the packet overrides. Where the strict
     * decoder throws, the lenient one is meant to differ: it tolerates the failure and reports it
     * instead of throwing, and may still hand back the actions that did decode. Those cases skip
     * the packet comparison and check only that the failure is reported as the same kind.
     */
    @TestFactory fun lenientDeltaPackets(): List<DynamicTest> {
        val vector = Json.parseToJsonElement(corpus.resolve("vectors/parse-delta-packet.json").readText()).jsonObject
        return vector.array("cases").map { raw ->
            val case = raw.jsonObject
            DynamicTest.dynamicTest("parse-delta-packet (lenient): ${case.string("name")}") {
                val decoded = Wire.lenientPacket(case.array("input")[0])
                if (case["throws"] == JsonPrimitive(true)) {
                    // Deliberate difference: no packet comparison, only the reported failure.
                    when (val kind = case.optionalString("error")) {
                        "unsupportedAction" -> assertTrue(decoded.unsupported.isNotEmpty(), "expected an unsupported action to be reported")
                        "malformed" -> {
                            assertNotNull(decoded.malformed, "expected a malformed packet to be reported")
                            assertTrue(decoded.unsupported.isEmpty())
                        }
                        else -> fail("parse-delta-packet case without an error kind: $kind")
                    }
                } else {
                    assertNull(decoded.malformed)
                    assertEquals(case["expected"], decoded.packet ?: JsonNull)
                    if (decoded.unsupported.isNotEmpty()) {
                        val groupChange = decoded.packet?.array("actions")?.any { it.jsonObject.string("action") in setOf("G", "S") } == true
                        assertTrue(groupChange, "only a group change may set an unsupported action aside")
                    }
                }
            }
        }
    }
    @TestFactory fun scenarios(): List<DynamicTest> = corpus.resolve("scenarios").listDirectoryEntries("*.json").sorted().map { file ->
        DynamicTest.dynamicTest(file.nameWithoutExtension) {
            val result = runScenario(Json.parseToJsonElement(file.readText()).jsonObject)
            assertEquals(JsonPrimitive(true), result["ok"], result.toString())
        }
    }
    @Test fun incorrectExpectationFailsTheVerdict() {
        val source = Json.parseToJsonElement(corpus.resolve("scenarios/bootstrap-then-delta.json").readText()).jsonObject
        val steps = source.array("steps").toMutableList()
        steps[0] = patch(steps[0].jsonObject, "state" to JsonPrimitive("syncing"))
        assertEquals(JsonPrimitive(false), runScenario(patch(source, "steps" to JsonArray(steps)))["ok"])
    }
    @Test fun manifestHashesMatchEveryCorpusFile() {
        val manifest = Json.parseToJsonElement(corpus.resolve("manifest.json").readText()).jsonObject
        val hashes = manifest["files"]!!.jsonObject
        hashes.forEach { (file, expected) ->
            val actual = java.security.MessageDigest.getInstance("SHA-256").digest(corpus.resolve(file).readBytes()).joinToString("") { "%02x".format(it) }
            assertEquals(expected.jsonPrimitive.content, actual, file)
        }
    }
}
