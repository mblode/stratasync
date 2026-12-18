// Fuzz properties for the wire decoders a client runs on server bytes.
import * as fc from "fast-check";

import { parseDeltaPacket } from "../../src/protocol/delta-packet.js";
import { readNdjsonLines } from "../../src/protocol/ndjson.js";
import { compareSyncId, parseSyncId } from "../../src/sync/sync-id.js";

const RUNS = Number(process.env.STRATASYNC_PROPERTY_RUNS ?? 300);

const digits = fc.stringMatching(/^\d{1,30}$/);

const streamOf = (bytes: Uint8Array, cuts: number[]) => {
  const offsets = [
    ...new Set(cuts.map((cut) => cut % (bytes.length + 1))),
  ].toSorted((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const offset of [...offsets, bytes.length]) {
    chunks.push(bytes.slice(start, offset));
    start = offset;
  }
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) {
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
};

describe("wire decoder fuzzing", () => {
  it("compareSyncId orders like the integers the strings encode", () => {
    fc.assert(
      fc.property(digits, digits, (a, b) => {
        const expected = Math.sign(Number(BigInt(a) - BigInt(b)));
        expect(Math.sign(compareSyncId(a, b))).toBe(expected);
        expect(Math.sign(compareSyncId(b, a))).toBe(0 - expected);
      }),
      { numRuns: RUNS }
    );
  });

  it("parseSyncId accepts exactly the digit strings", () => {
    fc.assert(
      fc.property(fc.oneof(digits, fc.anything()), (value) => {
        const valid = typeof value === "string" && /^\d+$/.test(value);
        if (valid) {
          expect(parseSyncId(value)).toBe(value);
        } else {
          expect(() => parseSyncId(value)).toThrow(TypeError);
        }
      }),
      { numRuns: RUNS }
    );
  });

  it("NDJSON lines survive any chunking of the bytes", async () => {
    const line = fc
      .string({ maxLength: 12, unit: "grapheme" })
      .filter((text) => !text.includes("\n"));
    await fc.assert(
      fc.asyncProperty(
        fc.array(line, { maxLength: 8 }),
        fc.array(fc.nat(), { maxLength: 10 }),
        async (lines, cuts) => {
          const bytes = new TextEncoder().encode(lines.join("\n"));
          const read: string[] = [];
          for await (const out of readNdjsonLines(streamOf(bytes, cuts))) {
            read.push(out);
          }
          expect(read).toEqual(
            lines.map((text) => text.trim()).filter(Boolean)
          );
        }
      ),
      { numRuns: RUNS }
    );
  });

  it("parseDeltaPacket fails cleanly and keeps lastSyncId consistent", () => {
    const action = fc.record(
      {
        action: fc.oneof(
          fc.constantFrom("I", "U", "D", "A", "V", "C", "G", "S"),
          fc.anything()
        ),
        createdAt: fc.anything(),
        data: fc.anything(),
        groupId: fc.anything(),
        groups: fc.anything(),
        id: fc.oneof(digits, fc.anything()),
        modelId: fc.oneof(fc.string(), fc.anything()),
        modelName: fc.oneof(fc.string(), fc.anything()),
      },
      { requiredKeys: [] }
    );
    const packet = fc.oneof(
      fc.anything(),
      fc.array(action),
      fc.record(
        {
          actions: fc.array(action),
          hasMore: fc.anything(),
          lastSyncId: fc.oneof(digits, fc.anything()),
        },
        { requiredKeys: ["actions"] }
      ),
      action
    );
    fc.assert(
      fc.property(
        fc.oneof(packet, fc.record({ packet, type: fc.constant("delta") })),
        (raw) => {
          let parsed: ReturnType<typeof parseDeltaPacket>;
          try {
            parsed = parseDeltaPacket(raw);
          } catch (error) {
            expect(error).toBeInstanceOf(Error);
            return;
          }
          if (parsed === null) {
            return;
          }
          expect(parsed.lastSyncId).toMatch(/^\d+$/);
          for (const parsedAction of parsed.actions) {
            expect(parsedAction.id).toMatch(/^\d+$/);
            expectTypeOf(parsedAction.modelId).toBeString();
            expectTypeOf(parsedAction.modelName).toBeString();
          }
        }
      ),
      { numRuns: RUNS }
    );
  });
});
