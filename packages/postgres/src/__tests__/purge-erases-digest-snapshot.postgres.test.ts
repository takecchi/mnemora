import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import type { Ctx, EventStore, LLMProvider, MemoryId, MemoryStore, Runtime } from "@mnemora/core";
import { createRuntime } from "@mnemora/core";
import {
  InMemoryEventStore,
  InMemoryMemoryStore,
  InMemoryOutboxStore,
  InMemoryTenantSettingsStore,
  InMemoryVectorStore,
} from "@mnemora/testkit/fixtures";
import { PostgresMemoryStore } from "../memory-store.js";
import { PostgresVectorStore } from "../vector-store.js";
import { PostgresEventStore } from "../event-store.js";
import { PostgresOutboxStore } from "../outbox-store.js";
import { PostgresTenantSettingsStore } from "../tenant-settings-store.js";
import {
  closeTestClient,
  getTestClient,
  resetTestDatabase,
  TEST_EMBEDDING_SPACE,
} from "./test-db.js";

/**
 * ADR 0712: 記憶を消す（`forget` → `purge`）と、その記憶の監査ログ（`memory_events`）に残っていた要旨の写し
 * （`digestSnapshot`）も消える。行（いつ何が起きたか）は残る。
 *
 * 呼び方は、mnemora を使うアプリが「消す」に使う形をなぞる——1件を消す・まとめて消す（関係の初期化）・
 * 複数のテナントにまたがって消す（キャラクターの削除）。どれも `Runtime.forget` → `Runtime.purge` を通る。
 * 記憶は `observe()` で作るので、`created` イベントの写しも対象に入る。
 */

let nextContents: string[] = [];
const llm: LLMProvider = {
  complete: async () => ({ content: "unused" }),
  completeStructured: async (_ctx, req) =>
    req.schema.parse({
      memories: nextContents.map((content) => ({ content, provenanceKind: "stated" })),
    }),
};

const shared = {
  llmProvider: llm,
  embeddingProvider: {
    space: TEST_EMBEDDING_SPACE,
    embed: async (_ctx: Ctx, texts: string[]) => texts.map(() => [1, 0, 0]),
  },
  hashContent: (content: string) => createHash("sha256").update(content).digest("hex"),
};

interface Kit {
  runtime: Runtime;
  memoryStore: MemoryStore;
  eventStore: EventStore;
  /** 監査ログの保存先を直に数える（store の読み口を経ずに）。`digestSnapshot` が非 null の行の数。 */
  countStoredSnapshots: (ids: readonly MemoryId[]) => Promise<number>;
}

const KITS: Array<[string, () => Promise<Kit>]> = [
  [
    "testkit の InMemory",
    async () => {
      const memoryStore = new InMemoryMemoryStore();
      const eventStore = new InMemoryEventStore(memoryStore, memoryStore.events);
      return {
        memoryStore,
        eventStore,
        countStoredSnapshots: async (ids) =>
          memoryStore.events.filter(
            (e) => e.memoryId !== null && ids.includes(e.memoryId) && e.digestSnapshot != null,
          ).length,
        runtime: createRuntime({
          ...shared,
          memoryStore,
          eventStore,
          vectorStore: new InMemoryVectorStore(memoryStore),
          outboxStore: new InMemoryOutboxStore(memoryStore.outboxJobs),
          tenantSettingsStore: new InMemoryTenantSettingsStore(memoryStore.activitySeq),
        }),
      };
    },
  ],
  [
    "Postgres",
    async () => {
      await resetTestDatabase();
      const { db } = await getTestClient();
      const memoryStore = new PostgresMemoryStore(db);
      const eventStore = new PostgresEventStore(db);
      return {
        memoryStore,
        eventStore,
        countStoredSnapshots: async (ids) => {
          const result = await db.execute(sql`
            SELECT count(*)::int AS n FROM memory_events
            WHERE memory_id = ANY(${sql.param([...ids])}::uuid[]) AND digest_snapshot IS NOT NULL
          `);
          return (result.rows[0] as { n: number }).n;
        },
        runtime: createRuntime({
          ...shared,
          memoryStore,
          eventStore,
          vectorStore: new PostgresVectorStore(db),
          outboxStore: new PostgresOutboxStore(db),
          tenantSettingsStore: new PostgresTenantSettingsStore(db),
        }),
      };
    },
  ],
];

/** `observe()` で記憶を作り、その id を返す。`created` イベントに要旨の写しが積まれていることも確かめる（この歯の前提）。 */
async function remember(kit: Kit, ctx: Ctx, contents: string[]): Promise<MemoryId[]> {
  nextContents = contents;
  const result = await kit.runtime.observe(ctx, { kind: "utterance", text: contents.join("。") });
  expect(result.extraction).toBe("ok");
  expect(result.memoryIds).toHaveLength(contents.length);
  for (const id of result.memoryIds) {
    const memory = await kit.memoryStore.get(ctx, id);
    const events = await kit.eventStore.list(ctx, { memoryId: id });
    expect(events.map((e) => [e.kind, e.digestSnapshot])).toEqual([["created", memory!.digest]]);
  }
  return result.memoryIds;
}

/** アプリが「消す」に使う形: forget してから、同じ id を purge する。 */
async function forgetAndPurge(
  kit: Kit,
  ctx: Ctx,
  target: { memoryId: MemoryId } | { memoryIds: MemoryId[] },
  reason: string,
): Promise<void> {
  const forgotten = await kit.runtime.forget(ctx, target, { reason });
  expect(forgotten.outcomes.every((o) => o.kind === "forgotten")).toBe(true);
  const purged = await kit.runtime.purge(ctx, target);
  expect(purged.supported).toBe(true);
  expect(purged.outcomes.every((o) => o.kind === "purged")).toBe(true);
}

/** 消した記憶の監査ログ: 行は created・forgotten・purged の3つが残り、どれにも要旨の写しが無い。 */
async function expectErased(kit: Kit, ctx: Ctx, ids: readonly MemoryId[], digests: string[]) {
  for (const id of ids) {
    const events = await kit.eventStore.list(ctx, { memoryId: id });
    expect(events.map((e) => [e.kind, e.digestSnapshot ?? null])).toEqual([
      ["created", null],
      ["forgotten", null],
      ["purged", null],
    ]);
    const serialized = JSON.stringify(events);
    for (const digest of digests) {
      expect(serialized).not.toContain(digest);
    }
  }
  expect(await kit.countStoredSnapshots(ids)).toBe(0);
}

async function digestsOf(kit: Kit, ctx: Ctx, ids: readonly MemoryId[]): Promise<string[]> {
  return Promise.all(ids.map(async (id) => (await kit.memoryStore.get(ctx, id))!.digest));
}

afterAll(async () => {
  await closeTestClient();
});

for (const [name, makeKit] of KITS) {
  describe(`${name}: 記憶を消すと、その記憶の監査ログの要旨も消える（ADR 0712）`, () => {
    it.each([
      ["{ memoryId }", (id: MemoryId) => ({ memoryId: id })],
      ["{ memoryIds }", (id: MemoryId) => ({ memoryIds: [id] })],
    ] as const)("1件を消す（target が %s）", async (_label, toTarget) => {
      const kit = await makeKit();
      const ctx: Ctx = { tenantId: "erase-digest-one" };
      const [target] = await remember(kit, ctx, ["一件目の秘密の事実"]);
      const digests = await digestsOf(kit, ctx, [target!]);

      await forgetAndPurge(kit, ctx, toTarget(target!), "user_requested_forget");

      await expectErased(kit, ctx, [target!], digests);
    });

    it("まとめて消す（関係の初期化: 複数の id を1回で forget → purge）", async () => {
      const kit = await makeKit();
      const ctx: Ctx = { tenantId: "erase-digest-reset" };
      const targets = await remember(kit, ctx, [
        "初期化で消す事実A",
        "初期化で消す事実B",
        "初期化で消す事実C",
      ]);
      const digests = await digestsOf(kit, ctx, targets);

      await forgetAndPurge(kit, ctx, { memoryIds: targets }, "user_reset_relationship");

      await expectErased(kit, ctx, targets, digests);
    });

    it("テナントをまたいで消す（キャラクターの削除: 自分のテナントと、別のテナントの記憶を、テナントごとに forget → purge）", async () => {
      const kit = await makeKit();
      const own: Ctx = { tenantId: "erase-digest-persona-own" };
      const other: Ctx = { tenantId: "erase-digest-persona-other" };
      const ownIds = await remember(kit, own, ["自分の箱の事実A", "自分の箱の事実B"]);
      const otherIds = await remember(kit, other, ["別の箱にある、そのキャラについての事実"]);
      const ownDigests = await digestsOf(kit, own, ownIds);
      const otherDigests = await digestsOf(kit, other, otherIds);

      await forgetAndPurge(kit, own, { memoryIds: ownIds }, "persona_deleted");
      await forgetAndPurge(kit, other, { memoryIds: otherIds }, "persona_deleted_subject");

      await expectErased(kit, own, ownIds, ownDigests);
      await expectErased(kit, other, otherIds, otherDigests);
    });
  });

  describe(`${name}: 消していない記憶の監査ログは、巻き添えで消えない（ADR 0712）`, () => {
    it("同じテナントの残す記憶・forget しただけの記憶・別のテナントの記憶は、行も要旨の写しもそのまま", async () => {
      const kit = await makeKit();
      const ctx: Ctx = { tenantId: "erase-digest-bystander" };
      const other: Ctx = { tenantId: "erase-digest-bystander-other" };
      const [target, kept, forgottenOnly] = await remember(kit, ctx, [
        "消す事実",
        "残す事実",
        "忘れるだけの事実",
      ]);
      const [otherTenant] = await remember(kit, other, ["別のテナントの事実"]);
      const [keptDigest, forgottenOnlyDigest] = await digestsOf(kit, ctx, [kept!, forgottenOnly!]);
      const [otherDigest] = await digestsOf(kit, other, [otherTenant!]);

      await kit.runtime.forget(ctx, { memoryId: forgottenOnly! }, { reason: "忘れるだけ" });
      await forgetAndPurge(kit, ctx, { memoryIds: [target!] }, "user_requested_forget");

      const snapshots = async (c: Ctx, id: MemoryId) =>
        (await kit.eventStore.list(c, { memoryId: id })).map((e) => [e.kind, e.digestSnapshot]);
      expect({
        kept: await snapshots(ctx, kept!),
        forgottenOnly: await snapshots(ctx, forgottenOnly!),
        otherTenant: await snapshots(other, otherTenant!),
      }).toEqual({
        kept: [["created", keptDigest]],
        forgottenOnly: [
          ["created", forgottenOnlyDigest],
          ["forgotten", forgottenOnlyDigest],
        ],
        otherTenant: [["created", otherDigest]],
      });
      expect(await kit.countStoredSnapshots([kept!, forgottenOnly!, otherTenant!])).toBe(4);
    });
  });
}
