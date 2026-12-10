import type { Pool } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Ctx, VectorFilter, VectorHit, VectorStore } from "@mnemora/core";
import { closePostgresClient, createPostgresClient } from "../client.js";
import { PostgresVectorStore } from "../vector-store.js";
import {
  associationCount,
  buildEquivalenceRuntime,
  recallTraces,
  seedEquivalenceDataset,
} from "./recall-equivalence-fixture.js";
import {
  closeTestClient,
  getTestClient,
  requireDatabaseUrl,
  resetTestDatabase,
  TEST_EMBEDDING_SPACE,
} from "./test-db.js";

/**
 * ADR 0709: `PostgresVectorStore` の `searchManyConcurrency`。`searchMany` のクエリを塊に分けて別のトランザクションで
 * 同時に流しても、返す結果（`recall()` が思い出す記憶の id と順）は1本に束ねたときと変わらないこと、
 * 同時に借りる接続の数が設定とプールの `max` を超えないことを縛る。
 */

afterAll(async () => {
  await closeTestClient();
});

beforeEach(async () => {
  await resetTestDatabase();
});

/** `searchMany` の結果を、key の並びごと比べられる形にする。 */
function entriesOf(map: Map<string, VectorHit[]>): [string, string[]][] {
  return [...map.entries()].map(([key, hits]) => [key, hits.map((h) => h.memoryId)]);
}

/** プールが同時に貸し出した接続の数の最大を数える。 */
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

describe("searchManyConcurrency: 思い出す記憶の id と順は変わらない（ADR 0709）", () => {
  it("recall(): 束ねる（既定）と、3本に分けて並べるとで、全クエリのトレース（ラベル・段・連想の起点）が完全に一致する", async () => {
    const { db } = await getTestClient();
    const before = new PostgresVectorStore(db);
    const after = new PostgresVectorStore(db, { searchManyConcurrency: 3 });
    const dataset = await seedEquivalenceDataset(db, before, { tenantId: "smc-recall" });

    const beforeTraces = await recallTraces(buildEquivalenceRuntime(db, before), dataset);
    const afterTraces = await recallTraces(buildEquivalenceRuntime(db, after), dataset);

    // 空回りしていない: 連想の段から実際に記憶が来ている（比べる対象が段3.5 を含む）。
    expect(associationCount(beforeTraces)).toBeGreaterThan(0);
    expect(afterTraces).toEqual(beforeTraces);
  });

  it("陽性対照: searchMany の結果を key の間でずらした store では、同じ比べ方がトレースの違いを捕まえる", async () => {
    const { db } = await getTestClient();
    const before = new PostgresVectorStore(db);
    const dataset = await seedEquivalenceDataset(db, before, { tenantId: "smc-control" });
    // 塊の結果を、わざと別のクエリの key へ割り当てる（並べたときに取り違える、という壊れ方の模型）。
    const rotated: VectorStore = Object.assign(Object.create(before) as VectorStore, {
      searchMany: async (
        ctx: Ctx,
        space: typeof TEST_EMBEDDING_SPACE,
        queries: { key: string; vector: number[] }[],
        opts: { limit: number; filter: VectorFilter },
      ) => {
        const real = await before.searchMany(ctx, space, queries, opts);
        const keys = [...real.keys()];
        const values = [...real.values()];
        return new Map(keys.map((k, i) => [k, values[(i + 1) % values.length]!]));
      },
    });

    const beforeTraces = await recallTraces(buildEquivalenceRuntime(db, before), dataset);
    const brokenTraces = await recallTraces(buildEquivalenceRuntime(db, rotated), dataset);

    expect(brokenTraces).not.toEqual(beforeTraces);
  });

  it("searchMany(): 重複した key・同点・ゼロベクトルを含むクエリで、Map の並びと各 key の結果が既定と完全に一致する", async () => {
    const { db } = await getTestClient();
    const before = new PostgresVectorStore(db);
    const dataset = await seedEquivalenceDataset(db, before, { tenantId: "smc-store" });
    const filter: VectorFilter = {
      tenantId: dataset.ctx.tenantId,
      status: ["active", "contested"],
    };
    const queries = [
      ...dataset.queries.map((vector, i) => ({ key: `q${i}`, vector })),
      { key: "zero", vector: [0, 0, 0] },
      { key: "q1", vector: dataset.queries[5]! }, // 後勝ち（q1 は最初の位置のまま、結果は5番目のクエリ）
    ];

    const expected = entriesOf(
      await before.searchMany(dataset.ctx, TEST_EMBEDDING_SPACE, queries, { limit: 7, filter }),
    );
    for (const concurrency of [2, 3, 5, 64]) {
      const after = new PostgresVectorStore(db, { searchManyConcurrency: concurrency });
      const actual = entriesOf(
        await after.searchMany(dataset.ctx, TEST_EMBEDDING_SPACE, queries, { limit: 7, filter }),
      );
      expect(actual, `searchManyConcurrency=${concurrency}`).toEqual(expected);
    }
    // 空回りしていない: 結果が空の key ばかりではない。
    expect(expected.filter(([, ids]) => ids.length > 0).length).toBeGreaterThan(queries.length / 2);
  });
});

describe("searchManyConcurrency: 同時に借りる接続の数（ADR 0709）", () => {
  it("既定は1本、3にすると3本、プールの max（2）を超えない", async () => {
    const { db, pool } = await getTestClient();
    const seedStore = new PostgresVectorStore(db);
    const dataset = await seedEquivalenceDataset(db, seedStore, {
      tenantId: "smc-conn",
      count: 30,
    });
    const filter: VectorFilter = {
      tenantId: dataset.ctx.tenantId,
      status: ["active", "contested"],
    };
    const queries = dataset.queries.slice(0, 3).map((vector, i) => ({ key: `a${i}`, vector }));

    const peakOf = async (store: PostgresVectorStore, target: Pool) => {
      // 能力の検査・統計の確認を先に済ませ、測る呼び出しには searchMany の本体だけを残す。
      await store.searchMany(dataset.ctx, TEST_EMBEDDING_SPACE, queries, { limit: 5, filter });
      const tracker = trackPeakCheckouts(target);
      try {
        await store.searchMany(dataset.ctx, TEST_EMBEDDING_SPACE, queries, { limit: 5, filter });
      } finally {
        tracker.stop();
      }
      return tracker.peak();
    };

    expect(await peakOf(new PostgresVectorStore(db), pool)).toBe(1);
    expect(await peakOf(new PostgresVectorStore(db, { searchManyConcurrency: 3 }), pool)).toBe(3);

    const small = createPostgresClient(requireDatabaseUrl(), { max: 2 });
    try {
      expect(
        await peakOf(new PostgresVectorStore(small.db, { searchManyConcurrency: 3 }), small.pool),
      ).toBe(2);
    } finally {
      await closePostgresClient(small);
    }
  });

  it("1以上の整数でない値は、作るときに断る（型は TypeError、範囲は RangeError）", async () => {
    const { db } = await getTestClient();
    expect(() => new PostgresVectorStore(db, { searchManyConcurrency: 0 })).toThrow(RangeError);
    expect(() => new PostgresVectorStore(db, { searchManyConcurrency: 1.5 })).toThrow(RangeError);
    expect(
      () =>
        new PostgresVectorStore(db, {
          searchManyConcurrency: "3" as unknown as number,
        }),
    ).toThrow(TypeError);
  });
});
