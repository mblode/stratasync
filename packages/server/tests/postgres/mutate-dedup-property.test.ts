// Property form of the Lean statement `dedup_fixed_all_interleavings`
// (verification/lean/StrataSync/Server.lean), against real PostgreSQL:
// concurrent submissions of the same (clientId, clientTxId), in any mix and
// order, commit one row and one sync action per transaction and every
// submission reports success with that action's sync id.
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import {
  bigserial,
  char,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as fc from "fast-check";
import postgres from "postgres";

import type { SyncModelConfig } from "../../src/config.js";
import { SyncDao } from "../../src/dao/sync-dao.js";
import { MutateService } from "../../src/mutate/mutate-service.js";

const RUNS = Number(process.env.STRATASYNC_PG_RUNS ?? 50);

describe.skipIf(!process.env.STRATASYNC_TEST_DATABASE_URL)(
  "PostgreSQL mutate dedup property",
  () => {
    const url = process.env.STRATASYNC_TEST_DATABASE_URL ?? "";
    const schemaName = `dedup_prop_${randomUUID().replaceAll("-", "")}`;
    const schema = pgSchema(schemaName);
    const tasks = schema.table("tasks", {
      id: uuid().primaryKey(),
      title: text(),
      workspaceId: text("workspace_id"),
    });
    const syncActions = schema.table("sync_actions", {
      action: char({ length: 1 }).notNull(),
      clientId: varchar("client_id", { length: 255 }),
      clientTxId: uuid("client_tx_id"),
      createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
        .defaultNow()
        .notNull(),
      data: jsonb().notNull(),
      groupId: uuid("group_id"),
      id: bigserial({ mode: "bigint" }).primaryKey(),
      model: varchar({ length: 100 }).notNull(),
      modelId: uuid("model_id").notNull(),
    });
    const memberships = schema.table("sync_group_memberships", {
      groupId: uuid("group_id"),
      id: uuid(),
      userId: uuid("user_id"),
    });
    let client: ReturnType<typeof postgres>;

    const taskModel: SyncModelConfig = {
      bootstrap: {
        buildScopeWhere: () => sql`true`,
        cursor: { idField: "id", type: "simple" },
        fields: ["id", "title", "workspaceId"],
      },
      groupKey: null,
      mutate: {
        actions: new Set(["I"]),
        idField: "id",
        insertFields: {
          title: { type: "string" },
          workspaceId: { type: "string" },
        },
        kind: "standard",
      },
      table: tasks,
    };

    beforeAll(async () => {
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
      ) {
        throw new Error("The dedup fixture only accepts a local database");
      }
      client = postgres(url, {
        max: 6,
        onnotice: () => {
          // Suppress expected schema-drop notices.
        },
      });
      const s = `"${schemaName}"`;
      await client.unsafe(`CREATE SCHEMA ${s}`);
      await client.unsafe(
        `CREATE TABLE ${s}.tasks (id uuid PRIMARY KEY, title text, workspace_id text)`
      );
      await client.unsafe(`CREATE TABLE ${s}.sync_actions (
        id bigserial PRIMARY KEY, model varchar(100) NOT NULL, model_id uuid NOT NULL,
        action char(1) NOT NULL, data jsonb NOT NULL, group_id uuid,
        client_id varchar(255), client_tx_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sync_actions_client_id_client_tx_id_unique UNIQUE (client_id, client_tx_id)
      )`);
      await client.unsafe(
        `CREATE TABLE ${s}.sync_group_memberships (id uuid, group_id uuid, user_id uuid)`
      );
    });

    afterAll(async () => {
      await client?.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await client?.end();
    });

    it("commits each transaction once and answers every copy with its id", async () => {
      const db = drizzle({ client });
      const dao = new SyncDao(db, {
        syncActions,
        syncGroupMemberships: memberships,
      });
      const service = new MutateService(db, dao, { Task: taskModel });

      await fc.assert(
        fc.asyncProperty(
          // Which transaction each concurrent submission carries.
          fc.array(fc.integer({ max: 2, min: 0 }), {
            maxLength: 8,
            minLength: 1,
          }),
          async (keys) => {
            const txs = [0, 1, 2].map(() => ({
              clientTxId: randomUUID(),
              modelId: randomUUID(),
            }));
            const results = await Promise.all(
              keys.map((key, index) =>
                service.mutate(
                  { groups: [], userId: "user-1" },
                  {
                    batchId: `b${index}`,
                    transactions: [
                      {
                        action: "INSERT",
                        clientId: "client-1",
                        clientTxId: txs[key].clientTxId,
                        modelId: txs[key].modelId,
                        modelName: "Task",
                        payload: { title: "t", workspaceId: "w1" },
                      },
                    ],
                  }
                )
              )
            );

            const syncIdOf = new Map<number, string>();
            for (const [index, result] of results.entries()) {
              expect(result.results[0].error).toBeUndefined();
              expect(result.results[0]).toMatchObject({ success: true });
              const syncId = String(result.results[0].syncId);
              const key = keys[index];
              expect(syncIdOf.get(key) ?? syncId).toBe(syncId);
              syncIdOf.set(key, syncId);
            }
            for (const [key, syncId] of syncIdOf) {
              const rows = await client.unsafe(
                `SELECT id FROM "${schemaName}".sync_actions WHERE client_tx_id = $1`,
                [txs[key].clientTxId]
              );
              expect(rows.map((row) => String(row.id))).toEqual([syncId]);
              const taskRows = await client.unsafe(
                `SELECT id FROM "${schemaName}".tasks WHERE id = $1`,
                [txs[key].modelId]
              );
              expect(taskRows).toHaveLength(1);
            }
          }
        ),
        { numRuns: RUNS }
      );
    }, 600_000);
  }
);
