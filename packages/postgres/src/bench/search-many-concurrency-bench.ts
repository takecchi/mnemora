#!/usr/bin/env node
/**
 * 手動ベンチ（ADR 0709）: `searchMany` を1本のトランザクションに束ねる形（既定）と、`searchManyConcurrency` で
 * クエリを別の接続に分けて同時に流す形とで、待ち時間・同時に借りる接続の数・DB 側の実行時間の合計を比べる。
 *
 * 実行: `DATABASE_URL` が本物の Postgres + pgvector を指している状態で
 * `MNEMORA_SCALE_BENCH_SKIP_MAIN=1 pnpm --filter @mnemora/postgres exec tsx src/bench/search-many-concurrency-bench.ts`。
 * 専用のデータベース（`mnemora_smc_bench`）を作り、終われば落とす。
 *
 * DB 側の実行時間は `pg_stat_statements` の `total_exec_time` の差で測る。拡張が無い・読み込まれていない
 * （`shared_preload_libraries`）ときは、その欄を `null` にして待ち時間だけを出す。
 *
 * - `BENCH_ROWS`: 1テナントの記憶の数。既定 20000
 * - `BENCH_DIMENSIONS`: 次元。既定 1536
 * - `BENCH_LIMIT`: 1クエリの limit（k'）。既定 96
 * - `BENCH_ANCHORS`: アンカー（クエリ）の数。既定 3（`DEFAULT_ASSOCIATION_ANCHOR_COUNT`）
 * - `BENCH_REPEAT`: 繰り返し。既定 30
 */

import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import type { Ctx, EmbeddingSpaceId, VectorFilter, VectorHit } from "@mnemora/core";
import { registerEmbeddingSpace } from "../vector-space.js";
import { embeddingSpaceTableName } from "../embedding-space-table.js";
import { PostgresVectorStore } from "../vector-store.js";
import {
  createScaleDatabase,
  seedMemories,
  seedVectors,
  teardownScaleDatabase,
} from "./scale-bench.js";

const TENANT = "smc-bench-tenant";

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  return raw === undefined ? fallback : Number(raw);
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]!;
}

/** `pg_stat_statements` が使えれば、この DB の `total_exec_time` の合計（ms）と呼び出し数を返す。 */
async function readExecTotals(pool: Pool): Promise<{ ms: number; calls: number } | null> {
  try {
    const result = await pool.query<{ ms: string | null; calls: string | null }>(
      `SELECT sum(total_exec_time)::text AS ms, sum(calls)::text AS calls
       FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    return { ms: Number(result.rows[0]?.ms ?? 0), calls: Number(result.rows[0]?.calls ?? 0) };
  } catch {
    return null;
  }
}

function trackPeakCheckouts(pool: Pool): { peak: () => number; stop: () => void } {
  let current = 0;
  let peak = 0;
  const onAcquire = () => {
    current += 1;
    peak = Math.max(peak, current);
  };
  const onRelease = () => {
    current -= 1;
  };
  pool.on("acquire", onAcquire);
  pool.on("release", onRelease);
  return {
    peak: () => peak,
    stop: () => {
      pool.removeListener("acquire", onAcquire);
      pool.removeListener("release", onRelease);
    },
  };
}

async function main(): Promise<void> {
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) throw new Error("DATABASE_URL が要る");
  const rows = envInt("BENCH_ROWS", 20_000);
  const dimensions = envInt("BENCH_DIMENSIONS", 1536);
  const limit = envInt("BENCH_LIMIT", 96);
  const anchorCount = envInt("BENCH_ANCHORS", 3);
  const repeat = envInt("BENCH_REPEAT", 30);

  const handle = await createScaleDatabase(baseUrl, "mnemora_smc_bench");
  try {
    await handle.pool.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements").catch(() => {});
    const space: EmbeddingSpaceId = {
      provider: "bench",
      model: `smc-dim${dimensions}`,
      dimensions,
    };
    await registerEmbeddingSpace(handle.pool, space);
    const table = embeddingSpaceTableName(space);
    const t0 = performance.now();
    await seedMemories(handle.pool, TENANT, rows, Math.max(20, Math.round(rows / 50)), 0.20261211);
    await seedVectors(handle.pool, TENANT, table, dimensions, 0.20261211);
    await handle.pool.query("ANALYZE memories");
    await handle.pool.query(`ANALYZE ${table}`);
    console.log(
      `seed: ${rows} rows x ${dimensions} dims in ${((performance.now() - t0) / 1000).toFixed(1)}s`,
    );

    // アンカーは実在の記憶のベクトル（連想はアンカーの埋め込みをクエリにする）。
    const anchorRows = await handle.pool.query<{ embedding: string }>(
      `SELECT e.embedding::text AS embedding FROM ${table} e
       JOIN memories m ON m.id = e.memory_id WHERE m.status = 'active' ORDER BY e.memory_id LIMIT $1`,
      [anchorCount * repeat],
    );
    const vectors = anchorRows.rows.map((r) => r.embedding.slice(1, -1).split(",").map(Number));
    const querySets = Array.from({ length: repeat }, (_, r) =>
      Array.from({ length: anchorCount }, (_, k) => ({
        key: `a${k}`,
        vector: vectors[r * anchorCount + k]!,
      })),
    );

    const ctx: Ctx = { tenantId: TENANT };
    const filter: VectorFilter = { tenantId: TENANT, status: ["active", "contested"] };
    const opts = { limit, filter };

    const variants = [
      { label: "束ねる（既定）", store: new PostgresVectorStore(handle.db) },
      {
        label: `並べる（searchManyConcurrency=${anchorCount}）`,
        store: new PostgresVectorStore(handle.db, { searchManyConcurrency: anchorCount }),
      },
    ];
    const outputs: Map<string, VectorHit[]>[][] = [];
    const report = [];
    for (const variant of variants) {
      // 温める（能力の検査・統計の確認・接続の確立を測りに入れない）。
      for (let i = 0; i < 3; i += 1)
        await variant.store.searchMany(ctx, space, querySets[0]!, opts);
      const before = await readExecTotals(handle.pool);
      const tracker = trackPeakCheckouts(handle.pool);
      const latencies: number[] = [];
      const results: Map<string, VectorHit[]>[] = [];
      for (const queries of querySets) {
        const s = performance.now();
        results.push(await variant.store.searchMany(ctx, space, queries, opts));
        latencies.push(performance.now() - s);
      }
      tracker.stop();
      const after = await readExecTotals(handle.pool);
      outputs.push(results);
      report.push({
        variant: variant.label,
        p50Ms: Number(quantile(latencies, 0.5).toFixed(2)),
        p90Ms: Number(quantile(latencies, 0.9).toFixed(2)),
        peakConnections: tracker.peak(),
        // 読む側の1文（pg_stat_statements 自身）を含むので、1回あたりに直すときは呼び出し数の差から1を引く。
        dbExecMsPerCall:
          before && after ? Number(((after.ms - before.ms) / repeat).toFixed(2)) : null,
        statementsPerCall:
          before && after ? Number(((after.calls - before.calls - 1) / repeat).toFixed(2)) : null,
      });
    }
    let mismatches = 0;
    for (let r = 0; r < repeat; r += 1) {
      if (JSON.stringify([...outputs[0]![r]!]) !== JSON.stringify([...outputs[1]![r]!])) {
        mismatches += 1;
      }
    }
    console.log(
      JSON.stringify({ rows, dimensions, limit, anchorCount, repeat, report, mismatches }, null, 2),
    );
  } finally {
    await teardownScaleDatabase(handle);
  }
}

await main();
