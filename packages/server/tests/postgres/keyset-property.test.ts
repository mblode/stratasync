// Property test of the composite keyset cursor against real PostgreSQL,
// mirroring the Lean statement `composite_keyset_exact`
// (verification/lean/StrataSync/Server.lean): paging `ASC NULLS LAST` over a
// unique key tuple never repeats a key and, once it stops, has emitted every
// key present throughout, whatever rows are inserted or deleted between pages.
import { randomUUID } from "node:crypto";

import { and } from "drizzle-orm";
import { integer, pgSchema, varchar } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as fc from "fast-check";
import postgres from "postgres";

import { createCursorStrategy } from "../../src/bootstrap/cursor.js";
import type { SyncDb } from "../../src/db.js";

interface Row {
  a: number | null;
  b: string | null;
  id: string;
}

const RUNS = Number(process.env.STRATASYNC_PG_RUNS ?? 100);

/** Tuple order under `ASC NULLS LAST` on every field. */
const compare = (x: Row, y: Row): number => {
  for (const field of ["a", "b", "id"] as const) {
    const left = x[field];
    const right = y[field];
    if (left === right) {
      continue;
    }
    if (left === null) {
      return 1;
    }
    if (right === null) {
      return -1;
    }
    return left < right ? -1 : 1;
  }
  return 0;
};

const rowArbitrary = fc.record({
  a: fc.option(fc.integer({ max: 2, min: 0 }), { nil: null }),
  b: fc.option(fc.constantFrom("x", "y"), { nil: null }),
});

describe.skipIf(!process.env.STRATASYNC_TEST_DATABASE_URL)(
  "PostgreSQL composite keyset property",
  () => {
    const url = process.env.STRATASYNC_TEST_DATABASE_URL ?? "";
    const schemaName = `keyset_prop_${randomUUID().replaceAll("-", "")}`;
    const schema = pgSchema(schemaName);
    const items = schema.table("items", {
      a: integer(),
      b: varchar({ length: 4 }),
      id: varchar({ length: 8 }).notNull(),
    });
    const table = `"${schemaName}".items`;
    let client: ReturnType<typeof postgres>;

    beforeAll(async () => {
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
      ) {
        throw new Error("The keyset fixture only accepts a local database");
      }
      client = postgres(url, {
        max: 2,
        onnotice: () => {
          // Suppress expected schema-drop notices.
        },
      });
      await client.unsafe(`CREATE SCHEMA "${schemaName}"`);
      await client.unsafe(
        `CREATE TABLE ${table} (id varchar(8) PRIMARY KEY, a integer, b varchar(4))`
      );
    });

    afterAll(async () => {
      await client?.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await client?.end();
    });

    it("never repeats or skips a stable key, with writes between pages", async () => {
      const db = drizzle({ client }) as unknown as SyncDb;
      const strategy = createCursorStrategy({
        fields: ["a", "b", "id"],
        syntheticId: (row) => String(row.id),
        type: "composite",
      });
      const [first, ...rest] = strategy.orderBy(items);

      await fc.assert(
        fc.asyncProperty(
          fc.array(rowArbitrary, { maxLength: 14 }),
          fc.integer({ max: 4, min: 1 }),
          // Between pages: insert a new row, or delete one of the new rows.
          fc.array(fc.option(rowArbitrary, { nil: null }), { maxLength: 8 }),
          async (initial, pageSize, writes) => {
            await client.unsafe(`TRUNCATE ${table}`);
            const insert = (row: Row) =>
              client.unsafe(
                `INSERT INTO ${table} (id, a, b) VALUES ($1, $2, $3)`,
                [row.id, row.a, row.b]
              );
            const stable = initial.map((row, index) => ({
              ...row,
              id: `s${String(index).padStart(2, "0")}`,
            }));
            for (const row of stable) {
              await insert(row);
            }

            const emitted: Row[] = [];
            const added: string[] = [];
            let inserted = 0;
            let cursor: unknown;
            let done = false;
            // Each write runs at most once, so paging ends: the Lean statement
            // promises completeness only once it stops.
            for (let page = 0; page < 100; page += 1) {
              const rows = (await db
                .select()
                .from(items)
                .where(and(strategy.whereCondition(items, cursor)))
                .orderBy(first, ...rest)
                .limit(pageSize)) as Row[];
              emitted.push(...rows);
              const last = rows.at(-1);
              if (!last || rows.length < pageSize) {
                done = true;
                break;
              }
              cursor = strategy.nextCursor(last);

              if (page >= writes.length) {
                continue;
              }
              const write = writes[page];
              if (write) {
                const id = `n${String(inserted).padStart(2, "0")}`;
                inserted += 1;
                added.push(id);
                await insert({ ...write, id });
              } else if (added.length > 0) {
                await client.unsafe(`DELETE FROM ${table} WHERE id = $1`, [
                  added.shift(),
                ]);
              }
            }

            for (let index = 1; index < emitted.length; index += 1) {
              expect(compare(emitted[index - 1], emitted[index])).toBe(-1);
            }
            expect(done).toBeTruthy();
            const ids = new Set(emitted.map((row) => row.id));
            for (const row of stable) {
              expect(ids.has(row.id)).toBeTruthy();
            }
          }
        ),
        { numRuns: RUNS }
      );
    }, 600_000);
  }
);
