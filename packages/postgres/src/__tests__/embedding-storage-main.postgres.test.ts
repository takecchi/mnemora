import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import type { Ctx, EmbeddingSpaceId } from "@mnemora/core";
import { buildNewMemoryFixture } from "@mnemora/testkit";
import { embeddingSpaceTableName } from "../embedding-space-table.js";
import { PostgresMemoryStore } from "../memory-store.js";
import { PostgresVectorStore } from "../vector-store.js";
import { registerEmbeddingSpace } from "../vector-space.js";
import { closeTestClient, getTestClient, seededRandom } from "./test-db.js";

/**
 * ADR 0713: 埋め込みのテーブルの `tenant_id`・`embedding`・`model` を STORAGE MAIN にして、埋め込みを行の中に置く。
 *
 * - 歯1: `registerEmbeddingSpace` が3列を MAIN にし、1,536 次元の行が TOAST に出ない（STORAGE を戻すと落ちる）。
 * - 歯2: 2,000 次元（HNSW の上限。1ページに収まらない大きさ）・長い `tenant_id` でも書けて、検索で返る。
 * - 歯3: `search()` の結果が、全件を距離で並べ直した結果（全件比較）と同じ順位になる。
 * - 歯4: migration 0036 が、既に在る EXTENDED のテーブルを MAIN にする（`--schema`・ビューの紛れ込み・2回目も）。
 *
 * 各歯は、自分の空間のテーブルを最初に DROP してから登録する。`registerEmbeddingSpace` は MAIN にするだけで
 * 戻さないので、前の実行で MAIN になったテーブルが残っていると、直しを外しても歯1が通ってしまうため。
 */

const SPACE_1536: EmbeddingSpaceId = {
  provider: "test",
  model: "storage-main-1536",
  dimensions: 1536,
};
const SPACE_2000: EmbeddingSpaceId = {
  provider: "test",
  model: "storage-main-2000",
  dimensions: 2000,
};

const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("../../migrations/0036_embedding_storage_main.sql", import.meta.url)),
  "utf8",
);

afterAll(async () => {
  await closeTestClient();
});

async function freshSpace(pool: Pool, space: EmbeddingSpaceId): Promise<string> {
  const table = embeddingSpaceTableName(space);
  await pool.query(`DROP TABLE IF EXISTS ${table}`);
  await registerEmbeddingSpace(pool, space);
  return table;
}

async function storageOf(pool: Pool, qualifiedTable: string): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ attname: string; attstorage: string }>(
    `SELECT attname, attstorage FROM pg_attribute
      WHERE attrelid = $1::regclass AND attname = ANY($2::text[])`,
    [qualifiedTable, ["tenant_id", "embedding", "model"]],
  );
  return Object.fromEntries(rows.map((r) => [r.attname, r.attstorage]));
}

/** TOAST に外出しされた値を持つ行を、列ごとに数える（PostgreSQL 17 の `pg_column_toast_chunk_id`）。 */
async function externalCounts(
  pool: Pool,
  table: string,
  tenantId: string,
): Promise<{ tenant_id: number; embedding: number; model: number; total: number }> {
  const { rows } = await pool.query<{
    tenant_id: string;
    embedding: string;
    model: string;
    total: string;
  }>(
    `SELECT count(*) FILTER (WHERE pg_column_toast_chunk_id(tenant_id) IS NOT NULL) AS tenant_id,
            count(*) FILTER (WHERE pg_column_toast_chunk_id(embedding) IS NOT NULL) AS embedding,
            count(*) FILTER (WHERE pg_column_toast_chunk_id(model) IS NOT NULL) AS model,
            count(*) AS total
       FROM ${table} WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0]!;
  return {
    tenant_id: Number(row.tenant_id),
    embedding: Number(row.embedding),
    model: Number(row.model),
    total: Number(row.total),
  };
}

function randomVector(random: () => number, dimensions: number): number[] {
  return Array.from({ length: dimensions }, () => random() * 2 - 1);
}

/** テナントに `count` 件の記憶と埋め込みを入れる。 */
async function seedTenant(
  space: EmbeddingSpaceId,
  tenantId: string,
  count: number,
  seed: number,
): Promise<{ ctx: Ctx; vectorStore: PostgresVectorStore; ids: string[] }> {
  const { db } = await getTestClient();
  const ctx: Ctx = { tenantId };
  const memoryStore = new PostgresMemoryStore(db);
  const vectorStore = new PostgresVectorStore(db);
  const random = seededRandom(seed);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const memory = await memoryStore.createMemory(
      ctx,
      buildNewMemoryFixture({
        tenantId,
        contentHash: `storage-main-${randomUUID()}`,
        embeddingStatus: "ready",
      }),
    );
    await vectorStore.upsert(ctx, space, memory.id, randomVector(random, space.dimensions));
    ids.push(memory.id);
  }
  return { ctx, vectorStore, ids };
}

describe("ADR 0713: 埋め込みの3列を STORAGE MAIN にする", () => {
  it("歯1: registerEmbeddingSpace が3列を MAIN にし、1,536 次元の行は3列とも TOAST に出ない", async () => {
    const { pool } = await getTestClient();
    const table = await freshSpace(pool, SPACE_1536);

    // 列の定義と、実際に書いた行の置き場所の両方を見る（soft にして、定義が違っても行の置き場所まで見て報告させる）。
    expect
      .soft(await storageOf(pool, table))
      .toEqual({ tenant_id: "m", embedding: "m", model: "m" });

    // 本番の `tenant_id`（30 文字前後）より長い 49 文字。MAIN でないと、行を収めるためにこの列が先に追い出される。
    const tenantId = `storage-main-${randomUUID()}`;
    await seedTenant(SPACE_1536, tenantId, 20, 1);

    expect(await externalCounts(pool, table, tenantId)).toEqual({
      tenant_id: 0,
      embedding: 0,
      model: 0,
      total: 20,
    });
  });

  it("歯1b: 2回目の registerEmbeddingSpace は表ロックを取らない（既に MAIN なら ALTER を打たない）", async () => {
    const { pool } = await getTestClient();
    const table = await freshSpace(pool, SPACE_1536);
    const before = await pool.query<{ relfilenode: string; xmin: string }>(
      `SELECT relfilenode, a.xmin::text AS xmin FROM pg_class c
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'embedding'
        WHERE c.oid = $1::regclass`,
      [table],
    );

    await registerEmbeddingSpace(pool, SPACE_1536);

    const after = await pool.query<{ relfilenode: string; xmin: string }>(
      `SELECT relfilenode, a.xmin::text AS xmin FROM pg_class c
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'embedding'
        WHERE c.oid = $1::regclass`,
      [table],
    );
    // `ALTER TABLE ... SET STORAGE` を打つと `pg_attribute` の行が書き直され、xmin が変わる。
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it("歯2: 2,000 次元・1,280 文字の tenant_id でも書けて、検索で返る（49 文字の tenant_id なら行の中に収まる）", async () => {
    const { pool } = await getTestClient();
    const table = await freshSpace(pool, SPACE_2000);
    expect(await storageOf(pool, table)).toEqual({ tenant_id: "m", embedding: "m", model: "m" });

    const longTenant = `storage-main-long-${randomUUID()}-${"x".repeat(1280)}`.slice(0, 1280);
    const long = await seedTenant(SPACE_2000, longTenant, 3, 2);
    const shortTenant = `storage-main-${randomUUID()}`;
    const short = await seedTenant(SPACE_2000, shortTenant, 3, 3);

    const longVectors = await long.vectorStore.getVectors(long.ctx, SPACE_2000, long.ids);
    expect(longVectors).toHaveLength(3);
    const hits = await long.vectorStore.search(long.ctx, SPACE_2000, longVectors[0]!.vector, {
      limit: 10,
      filter: { tenantId: longTenant },
    });
    expect(hits.map((h) => h.memoryId).sort()).toEqual([...long.ids].sort());
    expect(hits[0]!.memoryId).toBe(longVectors[0]!.memoryId);

    // 1ページに収まらない行は、MAIN でもその行の値だけが外へ出る（エラーにはならない）。
    const longCounts = await externalCounts(pool, table, longTenant);
    expect(longCounts.total).toBe(3);
    expect(longCounts.embedding).toBe(3);
    expect(longCounts.tenant_id).toBe(0);

    expect(await externalCounts(pool, table, shortTenant)).toEqual({
      tenant_id: 0,
      embedding: 0,
      model: 0,
      total: 3,
    });
    const shortHits = await short.vectorStore.search(
      short.ctx,
      SPACE_2000,
      randomVector(seededRandom(9), 2000),
      {
        limit: 10,
        filter: { tenantId: shortTenant },
      },
    );
    expect(shortHits.map((h) => h.memoryId).sort()).toEqual([...short.ids].sort());
  });

  // 陽性対照は変異試験で取った（ADR 0713「歯」）: `search()` の外側の ORDER BY から距離を外すと、この歯が赤になる。
  // HNSW を狭く使わせた結果と比べる対照は置かない。`hnsw.*` を SET する箇所は1つに限るという歯（ADR 0111 の検査2）があるため。
  it("歯3: search の結果は、全件を距離で並べ直した結果と同じ順位になる", async () => {
    const { pool } = await getTestClient();
    const table = await freshSpace(pool, SPACE_1536);
    const tenantId = `storage-main-${randomUUID()}`;
    const { ctx, vectorStore } = await seedTenant(SPACE_1536, tenantId, 300, 4);
    // 別のテナントの行が混ざっても、テナントの中だけで並ぶこと。
    await seedTenant(SPACE_1536, `storage-main-other-${randomUUID()}`, 50, 5);

    const limit = 20;
    // 全件比較: 並べ替えの鍵を式（`+ 0`）にして HNSW の索引を使わせず、テナントの全行の距離を測って並べる。
    const exact = async (query: number[]): Promise<string[]> => {
      const { rows } = await pool.query<{ memory_id: string }>(
        `SELECT e.memory_id FROM ${table} e
           JOIN memories m ON m.id = e.memory_id
          WHERE e.tenant_id = $1
          ORDER BY (e.embedding <=> $2::vector) + 0, m.recorded_at DESC, e.memory_id
          LIMIT ${limit}`,
        [tenantId, `[${query.join(",")}]`],
      );
      return rows.map((r) => r.memory_id);
    };

    const random = seededRandom(6);
    for (let q = 0; q < 5; q++) {
      const query = randomVector(random, 1536);
      const hits = await vectorStore.search(ctx, SPACE_1536, query, {
        limit,
        filter: { tenantId },
      });
      expect(hits).toHaveLength(limit);
      expect(hits.map((h) => h.memoryId)).toEqual(await exact(query));
    }
  });
});

describe("ADR 0713: migration 0036 は既に在る埋め込みのテーブルを MAIN にする", () => {
  /** `migrate.ts` と同じ形（1トランザクション、`schema` があれば `SET LOCAL search_path`）で 0036 を流す。 */
  async function runMigrationSql(pool: Pool, schema?: string): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (schema !== undefined) {
        await client.query(`SET LOCAL search_path TO "${schema}","public"`);
      }
      await client.query(MIGRATION_SQL);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** 型の既定の STORAGE（text は EXTENDED、pgvector の vector は EXTERNAL）。 */
  const LEGACY_STORAGE = { tenant_id: "x", embedding: "e", model: "x" };

  /** v2.1 までの `registerEmbeddingSpace` が作っていた形（STORAGE は型の既定）のテーブルを作る。 */
  async function createLegacyTable(pool: Pool, qualified: string): Promise<void> {
    await pool.query(`DROP TABLE IF EXISTS ${qualified} CASCADE`);
    await pool.query(`
      CREATE TABLE ${qualified} (
        tenant_id text NOT NULL,
        memory_id uuid NOT NULL,
        embedding vector(3) NOT NULL,
        model text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, memory_id)
      )`);
  }

  it("歯4: current_schema の EXTENDED のテーブルを MAIN にし、ビューは飛ばし、2回流しても通る", async () => {
    const { pool } = await getTestClient();
    const table = "memory_embeddings_storage_main_mig_legacy";
    const view = "memory_embeddings_storage_main_mig_view";
    await createLegacyTable(pool, table);
    await pool.query(`CREATE OR REPLACE VIEW ${view} AS SELECT * FROM ${table}`);
    expect(await storageOf(pool, table)).toEqual(LEGACY_STORAGE);

    try {
      await runMigrationSql(pool);
      expect(await storageOf(pool, table)).toEqual({ tenant_id: "m", embedding: "m", model: "m" });
      await runMigrationSql(pool);
      expect(await storageOf(pool, table)).toEqual({ tenant_id: "m", embedding: "m", model: "m" });
    } finally {
      await pool.query(`DROP VIEW IF EXISTS ${view}`);
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  it("歯4b: --schema のときは、そのスキーマのテーブルだけを MAIN にする", async () => {
    const { pool } = await getTestClient();
    const schema = "mnemora_storage_main_mig_test";
    const table = "memory_embeddings_storage_main_mig_schema";
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await createLegacyTable(pool, `${schema}.${table}`);
    await createLegacyTable(pool, table);

    try {
      await runMigrationSql(pool, schema);
      expect(await storageOf(pool, `${schema}.${table}`)).toEqual({
        tenant_id: "m",
        embedding: "m",
        model: "m",
      });
      expect(await storageOf(pool, table)).toEqual(LEGACY_STORAGE);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });
});
