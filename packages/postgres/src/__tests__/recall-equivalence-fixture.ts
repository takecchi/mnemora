import { createHash } from "node:crypto";
import type {
  Ctx,
  MemoryStore,
  RecallResult,
  Runtime,
  RuntimeDeps,
  VectorStore,
} from "@mnemora/core";
import { createRuntime } from "@mnemora/core";
import { buildNewMemoryFixture } from "@mnemora/testkit";
import type { Db } from "../client.js";
import { PostgresMemoryStore } from "../memory-store.js";
import { PostgresEventStore } from "../event-store.js";
import { PostgresOutboxStore } from "../outbox-store.js";
import { PostgresTenantSettingsStore } from "../tenant-settings-store.js";
import { seededRandom, TEST_EMBEDDING_SPACE } from "./test-db.js";

/**
 * 「速くする変更の前と後で、`recall()` が思い出す記憶の id と順が変わらない」ことを確かめる歯の共通の材料。
 *
 * 決まった種から記憶を作り、決まったクエリ群で `recall()` を呼び、返った記憶を「ラベル・どの段で来たか・連想の起点」の
 * 列にする。id はラベルへ引き直す（id は投入のたびに変わるので、ラベルで比べる）。連想（段3.5）を既定のまま走らせる。
 */

export const EQUIVALENCE_NOW = new Date("2026-12-11T00:00:00.000Z");

export interface EquivalenceDataset {
  ctx: Ctx;
  labelOf: Map<string, string>;
  queries: number[][];
}

const shared: Pick<RuntimeDeps, "llmProvider" | "embeddingProvider" | "hashContent" | "clock"> = {
  llmProvider: {
    complete: async () => ({ content: "unused" }),
    completeStructured: async () => {
      throw new Error("not used");
    },
  },
  embeddingProvider: {
    space: TEST_EMBEDDING_SPACE,
    embed: async (_ctx: Ctx, texts: string[]) => texts.map(() => [1, 0, 0]),
  },
  hashContent: (content: string) => createHash("sha256").update(content).digest("hex"),
  clock: { now: () => EQUIVALENCE_NOW },
};

export function buildEquivalenceRuntime(db: Db, vectorStore: VectorStore): Runtime {
  return createRuntime({
    ...shared,
    memoryStore: new PostgresMemoryStore(db),
    vectorStore,
    eventStore: new PostgresEventStore(db),
    outboxStore: new PostgresOutboxStore(db),
    tenantSettingsStore: new PostgresTenantSettingsStore(db),
  });
}

/**
 * 記憶を `count` 件作る。ベクトルは種つきの乱数（3次元）。距離の同点を作るため、一部は同じベクトルを持たせる。
 * `recordedAt` は1件ずつずらす（同点のタイブレークを `recorded_at` まで降ろす）。
 */
export async function seedEquivalenceDataset(
  db: Db,
  vectorStore: VectorStore,
  options: { tenantId: string; count?: number; queryCount?: number; seed?: number },
): Promise<EquivalenceDataset> {
  const count = options.count ?? 120;
  const queryCount = options.queryCount ?? 12;
  const rand = seededRandom(options.seed ?? 20261211);
  const ctx: Ctx = { tenantId: options.tenantId };
  const memoryStore: MemoryStore = new PostgresMemoryStore(db);
  const labelOf = new Map<string, string>();
  const vectors: number[][] = [];
  const t0 = EQUIVALENCE_NOW.getTime() - 86_400_000;
  for (let i = 0; i < count; i += 1) {
    // 5件に1件は、直前の記憶と同じベクトルにする（距離の同点）。
    const vector =
      i % 5 === 4 ? [...vectors[i - 1]!] : [rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1];
    vectors.push(vector);
    const label = `m${String(i).padStart(3, "0")}`;
    const memory = await memoryStore.createMemory(
      ctx,
      buildNewMemoryFixture({
        tenantId: ctx.tenantId,
        contentHash: label,
        content: label,
        digest: label,
        embeddingStatus: "ready",
        recordedAt: new Date(t0 + i * 1000),
        occurredAt: new Date(t0),
        decayFloorAt: new Date("2031-01-01T00:00:00.000Z"),
        halfLifeHours: 1e6,
      }),
    );
    await vectorStore.upsert(ctx, TEST_EMBEDDING_SPACE, memory.id, vector);
    labelOf.set(memory.id, label);
  }
  const queries = Array.from({ length: queryCount }, () => [
    rand() * 2 - 1,
    rand() * 2 - 1,
    rand() * 2 - 1,
  ]);
  return { ctx, labelOf, queries };
}

/** `recall()` の結果を「ラベル:段:連想の起点」の列にする。 */
export function traceOf(result: RecallResult, labelOf: Map<string, string>): string[] {
  return result.memories.map((m) => {
    const label = labelOf.get(m.memoryId) ?? `?${m.memoryId}`;
    const anchor =
      m.associationOf === undefined ? "" : (labelOf.get(m.associationOf) ?? `?${m.associationOf}`);
    return `${label}:${m.retrievedVia}:${anchor}`;
  });
}

/** 全クエリについて `recall()` を呼び、トレースの列を返す。 */
export async function recallTraces(
  runtime: Runtime,
  dataset: EquivalenceDataset,
  limit = 5,
): Promise<string[][]> {
  const traces: string[][] = [];
  for (const query of dataset.queries) {
    const result = await runtime.recall(dataset.ctx, { vector: query, limit });
    traces.push(traceOf(result, dataset.labelOf));
  }
  return traces;
}

/** トレースの中で連想（段3.5）から来た記憶の数。比べる対象が空でないこと（歯が空回りしていないこと）を確かめるのに使う。 */
export function associationCount(traces: string[][]): number {
  return traces.flat().filter((t) => t.includes(":association:")).length;
}
