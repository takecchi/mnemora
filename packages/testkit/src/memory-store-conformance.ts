import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { EmbeddingStatus, EventRetentionSetting } from "@mnemora/core";
import type {
  ContestedGroupMembershipMismatchError,
  ContestedWithoutCompanionError,
  Ctx,
  Memory,
  MemoryEvent,
  MemoryId,
  MemoryPurgeConflictError,
  MemoryStatusConflictError,
  MemoryStore,
  NewMemory,
  NewRecallRecord,
  NewMemoryEvent,
  OutboxJobRecord,
  RecallId,
} from "@mnemora/core";
import {
  defaultActivityDecayStrategy,
  defaultDecayStrategy,
  FILTERED_CONDITION_SCOPE_RELATION,
  isContestedGroupMembershipMismatchError,
  isContestedWithoutCompanionError,
  isMemoryPurgeConflictError,
  isMemoryStatusConflictError,
  MemorySchema,
} from "@mnemora/core";
import {
  expectRejectsWithoutStoreError,
  expectRejectsWithStoreError,
  expectStoreError,
} from "./error-guards.js";
import {
  expectMalformedIdentifierRejection,
  MALFORMED_IDENTIFIER_CASES,
  WELL_FORMED_NON_BMP_IDENTIFIER,
} from "./malformed-identifier-cases.js";
import { buildNewMemoryFixture, buildNewObservationFixture } from "./test-data.js";
/** 明示の例外の目印（DB の生の例外は「Failed query: …」で始まり、この文言を含まない）。 */
const FLOAT4_MESSAGE = /does not fit in a Postgres "real" \(float4\) column/;

/**
 * 「対象が無い」系の検査専用の、well-formed だが実在しない id。
 *
 * この適合テストは複数の `MemoryStore` 実装（postgres / in-memory）に同じ入力を
 * 投げて、*同じ種類の*失敗になることを測る（このファイル冒頭の doc コメント参照）。
 * `packages/postgres` の `memories.id` は `uuid` 型（migrations/0001_init.sql）で、
 * `setEmbeddingStatus`/`reinforce`/`updateStatus` は `getObservation` と違い
 * `isUuidLike` による事前チェックを持たない（packages/postgres/src/memory-store.ts）ため、
 * UUID の形をしていない文字列（例: 旧 `"does-not-exist"`）を渡すと Postgres 側だけ
 * SQL 実行時点でドライバの `invalid input syntax for type uuid` が飛ぶ——in-memory側は
 * 意図した「memory not found」を投げる。**id を well-formed な UUID に揃えないと、
 * 両実装がここで初めて違う種類の失敗を返すようになり、後段でメッセージを
 * `/memory not found for tenant/` に固定したときに、測りたい対象（「対象が無い」を
 * 両実装が同じに扱っているか）ではなく、この入力形式の食い違いだけで赤くなってしまう**。
 * `randomUUID()` で実行のたびに新しい値を生成すれば、fixture が作る実在の id
 * （store が発行する UUID）と衝突しないことは構造的に保証される。
 */
const NONEXISTENT_MEMORY_ID = randomUUID();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 「対象が無い」異常系が投げる例外を検査するための、両実装に共通する部分文字列。
 *
 * `packages/postgres/src/memory-store.ts` は
 * `PostgresMemoryStore: memory not found for tenant: ${id}`、
 * `InMemoryMemoryStore`（packages/testkit/src/__fixtures__/in-memory-memory-store.ts）は
 * `InMemoryMemoryStore: memory not found for tenant: ${id}` を投げる——共通する安定した
 * 部分が `memory not found for tenant`。引数なしの `.rejects.toThrow()` は「何かが
 * 投げられた」しか測らないため、`if (!memory) throw ...` を消しても、null に対する
 * プロパティアクセスが投げる `TypeError`（例: `Cannot set properties of null`）で
 * 同じく満たされてしまい、意図した「対象が無い」分岐を検査したことにならない。
 * メッセージをこのパターンに固定することで、`TypeError` のような別種の失敗と
 * 区別する。
 */
const NOT_FOUND_ERROR_MESSAGE = /memory not found for tenant/;

/** {@link describeMemoryStoreConformance} に渡す設定。必須のフックと、`supports*` の宣言（実装していない任意メソッドの歯を skip にする）を持つ。 */
export interface MemoryStoreConformanceOptions {
  /** テスト出力に出す adapter 名（例: "postgres", "in-memory"）。 */
  name: string;
  /** テストケースごとに独立した状態を持つ新しい MemoryStore を返す。 */
  createStore: () => MemoryStore | Promise<MemoryStore>;
  /**
   * `recordUsage` を呼ぶ前に、有効な `recallId` を用意するためのフック。**必須。**
   *
   * docs/memory-model.md §10 の DDL は `recall_usages.recall_id` を `recalls(id)` への
   * 外部キーにしている。`MemoryStore` interface 自体には「recall を記録する」操作が無い
   * （それは recall() の実装、roadmap.md 段階4の責務）ため、この適合テストは
   * `recordUsage` を単体で検査する際に使う `recallId` をどう用意するかを adapter に委ねる。
   *
   * **ADR 0047 より前は省略可で、省略時は固定文字列 `"recall-1"` を使っていた**——
   * 当時は「外部キーを持たない in-memory 実装向け」の既定として正当だったが、ADR 0047 で
   * `InMemoryMemoryStore`/`FakeMemoryStore` にも `recall_usages` 相当の外部キーを適用した
   * ため、この既定は「実在しない recallId」を意味するようになった。**省略可のオプションの
   * ままにしないこと**——`vector-store-conformance.ts` の `prepareMemoryId`
   * （ADR 0034）と同じ理由: 省略できると「外部キーを実際に検査できる adapter」と
   * 「検査できない adapter」が同じ緑色の出力になる。
   */
  prepareRecallId: (ctx: Ctx) => Promise<RecallId> | RecallId;
  /**
   * ADR 0031: `updateStatusWithEvent` が実際に `memory_events`（相当）へ書いたイベントを
   * 読み出すためのフック。**必須。**「CAS に弾かれたときイベントが1件も積まれていないこと」
   * を検査するには、適合テストがイベントを直接読める必要がある——`MemoryStore` interface
   * 自体には「あるメモリに紐づくイベントを読む」操作が無い（それは `EventStore` の責務）ため、
   * `prepareRecallId` / `outbox-store-conformance.ts` の `seedJob` と同じ理由で、
   * adapter ごとの用意の仕方を呼び出し側に委ねる。**省略可のオプションにしないこと**——
   * 省略できると「検査した」adapter と「検査していない」adapter が同じ緑色の出力になり、
   * このリポジトリが ADR 0011/0025/0027/0028 で繰り返した「名乗れる以上の精度を主張する」
   * 族の失敗を、フックの省略という形で再現することになる。
   */
  listEventsForMemory: (ctx: Ctx, memoryId: MemoryId) => Promise<MemoryEvent[]> | MemoryEvent[];
  /**
   * Issue #207/#933 PR2（ADR 0381）: `markContestedGroup` が `memory_relations` へ
   * 書いた行を、`memoryId` を起点に読むフック（`listEventsForMemory` と同じ理由——
   * `MemoryStore` 自体には関係を読む操作が無い。それは `RelationStore` の責務）。
   * `supportsMarkContestedGroup: true` を渡すときは、有効期間が重なる組にだけ行を
   * 張ることを検査する歯のために、これも渡すこと。省略すると、その歯は生成されない
   * （CAS 系の歯はこのフックを使わないので、省略しても他の歯には影響しない）。
   */
  listRelationsForMemory?:
    | ((
        ctx: Ctx,
        memoryId: MemoryId,
      ) => Promise<Array<{ memoryId: MemoryId }>> | Array<{ memoryId: MemoryId }>)
    | undefined;
  /**
   * ADR 0079: `requeueEmbedJobs` が積み直した `embed` ジョブを、**運搬役が実際に
   * claim できるところまで**検査するためのフック。**必須。**
   *
   * `requeueEmbedJobs` の眼目は「`embeddingStatus` が `pending` に戻ること」ではなく
   * **「もう一度処理されるようになること」**である。前者だけを見る歯は、outbox への
   * INSERT を丸ごと落としても緑のままになる——`recall` から見た `notIndexed.pending` が
   * 増えるだけで、**直すつもりが「待っても解けない `pending`」を増やす**という、
   * この ADR がまさに塞ごうとしている状態そのものを作る。
   *
   * `MemoryStore` interface 自体には「積まれたジョブを claim する」操作が無い
   * （それは `OutboxStore` の責務）ため、`prepareRecallId` / `listEventsForMemory` と
   * 同じ理由で、adapter ごとの用意の仕方を呼び出し側に委ねる。**省略可のオプションに
   * しないこと**——省略できると「積み直しが本当に運ばれる adapter」と「戻しただけの
   * adapter」が同じ緑色の出力になる。
   *
   * 実装は `OutboxStore.claimBatch` を `kinds: ["embed"]` で呼んで返すこと
   * （`now` は呼び出し側が渡す。`leaseMs` はこの検査の中だけの値でよい）。
   */
  claimEmbedJobs: (ctx: Ctx, now: Date) => Promise<OutboxJobRecord[]> | OutboxJobRecord[];
  /**
   * Issue #134 / ADR 0100: 対象の `MemoryStore` 実装が `supersedeWithNewMemories`
   * （任意メソッド）を実装しているかどうか。**必須。**
   *
   * ADR 0031 決定9 / ADR 0047 決定7 と同じ判断——**省略可にしないこと。**省略できると
   * 「原子性の歯を実際に検査した」adapter と「検査していない」adapter が同じ緑色の
   * 出力になり、このリポジトリが ADR 0011/0025/0027/0028/0034/0047 で繰り返した
   * 「名乗れる以上の精度を主張する」族の失敗を、フックの省略という形で再現することになる。
   *
   * `true` なら原子性の歯（成功／CAS 競合が `conflicted` に出て他は commit される／対象
   * 不在で「memory not found」・news の作成ごと rollback／`supersededById` の外部キー／
   * `news` が複数件）を実行する。`false` なら
   * `expect(store.supersedeWithNewMemories).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない（`docs/autonomy.md` ⛔、マネージャー指示）。
   */
  supportsSupersedeWithNewMemories: boolean;
  /**
   * Issue #1226 / [ADR 0375](../../../docs/decisions/0375-purge-scope-widened.md) 決定7
   * （クローン miku の判断）: 対象の `MemoryStore` 実装が `createMemoryWithOutbox`/
   * `supersedeWithNewMemories?` の `opts.abortIfForgotten`（`SourceMemoryForgottenError`
   * を投げて書き込みを打ち切る、書き込みと同一トランザクションの `SELECT … FOR UPDATE`
   * による見直し）を実装しているかどうか。
   *
   * ⚠ **`supportsOnlyMemoryIdsFilter`/`supportsLabels` と同じ、任意（省略可）の3状態フラグ
   * である。`supportsSupersedeWithNewMemories` のように必須にしない**——[ADR 0237](../../../docs/decisions/0237-restore-superseded-dry-run-preview.md)
   * が「新しい独立した能力のフラグを必須にすると、その能力を知らない既存の呼び出し側の
   * `describeMemoryStoreConformance(...)` がコンパイルできなくなる」と学んだのと同じ理由
   * （PR #524 が `supportsPreviewRestoreSupersededBy` を必須にして壊し、PR #526 で
   * `?` へ戻した前例）。`opts.abortIfForgotten` は `createMemoryWithOutbox`/
   * `supersedeWithNewMemories?` という**既存の**任意メソッドに足した**新しい**パラメータ
   * であり、`@mnemora/postgres` 以外の既存 adapter がこれを実装していないことは
   * 「壊れている」ではない（interface の doc コメント「渡しても無視され、例外は
   * 投げられない」参照）——**この能力を持たない adapter が大半である前提**で、
   * 新しく必須フラグを足して壊す判断は採らない。
   *
   * - `true`: 契約の歯（`abortIfForgotten` に forgotten な id を含めると
   *   `SourceMemoryForgottenError` を投げ、`news`/`supersede`・INSERT のどちらも一切
   *   書かれない、forgotten でない id だけなら今日どおり書き込む、空配列・省略なら
   *   見直しを一切行わない）を実行する。`supersedeWithNewMemories?` 自体を実装しない
   *   adapter（`supportsSupersedeWithNewMemories: false`）では、この歯のうち
   *   `supersedeWithNewMemories` 側だけを自動的に飛ばす。
   * - `false`: `abortIfForgotten` に forgotten な id を渡しても無視され、今日どおり
   *   書き込みが行われることを積極的に assert する——`supportsOnlyMemoryIdsFilter: false`
   *   と同じ「メソッド自体は在るが、この欄は効かない」形。
   * - **省略（`undefined`）**: この adapter に対してこの歯を検査していない、という
   *   意思表示。⛔ **黙って何も登録しない、にはしない**——常に green で終わる named
   *   `it` を1本登録し、テスト名で「検査していない」ことを明示する
   *   （`supportsOnlyMemoryIdsFilter`/`supportsLabels` と同じ規律）。
   */
  supportsAbortIfForgotten?: boolean | undefined;
  /**
   * [ADR 0420](../../../docs/decisions/0420-consolidate-reflect-abort-on-superseded-and-all-conflicted.md) /
   * [ADR 0546](../../../docs/decisions/0546-conformance-suite-adds-round31-promises.md):
   * 対象の `MemoryStore` 実装が `opts.abortIfSuperseded`（`createMemoryWithOutbox`・
   * `supersedeWithNewMemories?`・`createMemoriesWithOutboxAndEvents?` の3口。渡した id の
   * 1件以上が書き込みの直前に見直して `superseded` なら `SourceMemoryStatusChangedError` を
   * 投げ、何も書かない）を実装しているかどうか。
   *
   * ⚠ **`supportsAbortIfForgotten` と同じ、任意（省略可）の3状態フラグである**——必須にすると
   * この口を知らない既存の呼び出し側の `describeMemoryStoreConformance(...)` がコンパイルできなく
   * なる（ADR 0237 の教訓。`@mnemora/testkit` は公開されている）。
   *
   * - `true`: 契約の歯（`abortIfSuperseded` に superseded な id を含めると
   *   `SourceMemoryStatusChangedError`（`method`・`changed`）を投げて何も書かない、active だけ・空配列・
   *   省略なら今日どおり書く）を実行する。`supersedeWithNewMemories?` /
   *   `createMemoriesWithOutboxAndEvents?` を実装しない adapter
   *   （`supportsSupersedeWithNewMemories: false` / `supportsCreateMemoriesWithOutboxAndEvents` が
   *   `true` でない）では、その口の歯だけを自動的に飛ばす。
   * - `false`: `abortIfSuperseded` に superseded な id を渡しても無視され、今日どおり書き込みが行われる
   *   ことを積極的に assert する（`supportsAbortIfForgotten: false` と同じ形）。
   * - **省略（`undefined`）**: この adapter に対してこの歯を検査していない、という意思表示。常に green で
   *   終わる named `it` を1本登録し、テスト名で「検査していない」ことを明示する（`it.skip` にしない）。
   */
  supportsAbortIfSuperseded?: boolean | undefined;
  /**
   * [ADR 0420](../../../docs/decisions/0420-consolidate-reflect-abort-on-superseded-and-all-conflicted.md) /
   * [ADR 0546](../../../docs/decisions/0546-conformance-suite-adds-round31-promises.md):
   * 対象の `MemoryStore` 実装が `supersedeWithNewMemories?` の `opts.abortIfAllConflicted: true`
   * （`supersede` の対象が**すべて** CAS に弾かれたら、news ごと巻き戻して
   * `SourceMemoryStatusChangedError` を投げる）を実装しているかどうか。
   *
   * ⚠ **`supportsAbortIfForgotten` と同じ、任意（省略可）の3状態フラグである**（理由も同じ）。
   *
   * - `true`: 契約の歯（全件が CAS に弾かれたら news ごと巻き戻す、1件でも通れば部分成功、省略・`false` は
   *   今日どおり `conflicted` に積んで返す）を実行する。`supportsSupersedeWithNewMemories` が `true`
   *   でない adapter では検査する口が無いので、口が無いことだけを assert する。
   * - `false`: `abortIfAllConflicted: true` を渡しても無視され、全件が弾かれても例外にならず今日どおり
   *   `conflicted` に積まれる（news は書かれる）ことを積極的に assert する。
   * - **省略（`undefined`）**: 「⚠ 未検査」の named `it` を1本だけ登録する（`it.skip` にしない）。
   */
  supportsAbortIfAllConflicted?: boolean | undefined;
  /**
   * Issue #210 / ADR 0115: 対象の `MemoryStore` 実装が `purgeExpiredEvents`
   * （任意メソッド）を実装しているかどうか。**必須。**
   *
   * ADR 0031 決定9 / ADR 0100 と同じ判断——省略可にしない。`true` なら削除の歯
   * （境界・テナント越境しない・`limit`/`reachedLimit`・`dryRun` で1行も変わらない・
   * `events_purged` が件数と期間を持つ・`events_purged` 自身は対象から除外される）を
   * 実行する。`false` なら `expect(store.purgeExpiredEvents).toBeUndefined()` を
   * 積極的に assert する。
   */
  supportsPurgeExpiredEvents: boolean;
  /**
   * Issue #210 / ADR 0115: `purgeExpiredEvents` が積んだ `events_purged` イベント
   * （`memoryId: null`）を読み出すためのフック。`supportsPurgeExpiredEvents: true` の
   * ときだけ呼ばれる。`listEventsForMemory` と同じ理由で必須にする——`MemoryStore`
   * interface 自体には「あるテナントの `events_purged` を読む」操作が無いため。
   */
  listPurgedEvents: (ctx: Ctx) => Promise<MemoryEvent[]> | MemoryEvent[];
  /**
   * [ADR 0404](../../../docs/decisions/0404-purge-expired-recalls-and-completed-outbox-jobs.md):
   * 対象の `MemoryStore` 実装が `purgeExpiredRecalls`（任意メソッド）を実装しているかどうか。
   *
   * ⚠ **`supportsAbortIfForgotten` と同じ、任意（省略可）の3状態フラグである**——必須にすると
   * この口を知らない既存の呼び出し側の `describeMemoryStoreConformance(...)` がコンパイルできなく
   * なる（`@mnemora/testkit` は公開されている。ADR 0237 の教訓）。
   *
   * - `true`: 契約の歯（境界・`recall_usages` ごと消える・消した recall への `recordUsage` が
   *   拒まれる・テナント越境しない・`limit`/`reachedLimit`・`dryRun` で1行も変わらない）を実行する。
   *   **各 `it` の冒頭で口の存在を要求する**——実装が無い adapter が `true` を名乗ると赤になる。
   * - `false`: `expect(store.purgeExpiredRecalls).toBeUndefined()` を積極的に assert する。
   * - **省略**: 「⚠ 未検査」の named it を1本だけ登録する（`it.skip` にしない）。
   */
  supportsPurgeExpiredRecalls?: boolean | undefined;
  /**
   * [ADR 0354](../../../docs/decisions/0354-atomic-event-retention-purge.md) /
   * [ADR 0546](../../../docs/decisions/0546-conformance-suite-adds-round31-promises.md):
   * 対象の `MemoryStore` 実装が `purgeExpiredEventsByRetention`（任意メソッド。テナントの保持期間の
   * 読みと削除を同じ操作で行う）を実装しているかどうか。
   *
   * ⚠ **`supportsPurgeExpiredRecalls` と同じ、任意（省略可）の3状態フラグである**（必須にすると既存の
   * 呼び出し側がコンパイルできなくなる）。`supportsPurgeExpiredEvents`（必須）とは別の口のフラグである。
   *
   * - `true`: 契約の歯（保持期間が未設定なら `{ kind: "unset" }`・`"unlimited"` なら `{ kind: "unlimited" }`
   *   で1行も消さない、日数なら `now` から遡った cutoff で消して `{ kind: "executed", result }` を返す、
   *   `dryRun` は1行も消さない、他テナントの設定を読まない）を実行する。
   *   ⚠ **`setEventRetention` が要る**（保持期間を設定する口は `MemoryStore` に無いため。渡さずに `true`
   *   にすると、各 `it` が説明つきの例外で赤くなる）。`listEventsForMemory` も使う。
   * - `false`: `expect(store.purgeExpiredEventsByRetention).toBeUndefined()` を積極的に assert する。
   * - **省略**: 「⚠ 未検査」の named it を1本だけ登録する（`it.skip` にしない）。
   */
  supportsPurgeExpiredEventsByRetention?: boolean | undefined;
  /**
   * `supportsPurgeExpiredEventsByRetention: true` のときだけ呼ばれる、テナントのイベント保持期間を設定する
   * フック（`TenantSettingsStore.setEventRetention` を呼べばよい）。`listEventsForMemory` と同じ理由で要る——
   * `MemoryStore` interface 自体には保持期間を設定する操作が無い。`{ kind: "days", days }` は日数、
   * `{ kind: "unlimited" }` は無期限。**設定しないテナントは `unset` のまま**（歯が「未設定」を測るのに使う）。
   */
  setEventRetention?:
    ((ctx: Ctx, retention: EventRetentionSetting) => Promise<void> | void) | undefined;
  /**
   * [ADR 0437](../../../docs/decisions/0437-helpers-params-subject-ids-repurge.md) 決定3:
   * 対象の `MemoryStore` 実装が `scrubPurged`（任意メソッド。v1.1.0 より前に purge した行の残骸を、
   * purge のかけ直しで消す口）を実装しているかどうか。`supportsPurgeMemory: true` のときだけ見る。
   *
   * ⚠ `supportsPurgeExpiredRecalls` と同じ、任意（省略可）の3状態フラグである（必須にすると、この口を
   * 知らない既存の呼び出し側がコンパイルできなくなる）。
   *
   * - `true`: 契約の歯（v1.0.x 相当の purge 済みの行の `tags`・`attributes`・claim key・label の紐付けが消え、
   *   `proposedCount` が揃う・べき等で二重に数え減らさない・今のコードで purge した行を数え減らさない・
   *   未 purge の行／他テナントの行は触らない・存在しない id で例外にしない）を実行する。
   *   **`seedLegacyPurgedRow` が必要**（無ければ赤）。
   * - `false`: `expect(store.scrubPurged).toBeUndefined()` を積極的に assert する。
   * - **省略**: 「⚠ 未検査」の named it を1本だけ登録する（`it.skip` にしない）。
   */
  supportsScrubPurged?: boolean | undefined;
  /**
   * `supportsScrubPurged: true` のときに呼ばれる。**v1.1.0 より前の `purgeMemory` が残した状態**を作る:
   * `status = 'forgotten'` の行を、`content`・`digest` をトゥームストーンへ上書きして `purgedAt` を立てるだけにする
   * （`tags`・`attributes`・claim key・label の紐付けは触らない）。現在の `purgeMemory` は、それらも消すので、
   * 公開の口だけではこの状態を作れない——adapter ごとに、生 SQL や内部の状態の書き換えで作る。
   */
  seedLegacyPurgedRow?: ((ctx: Ctx, memoryId: string) => Promise<void>) | undefined;
  /**
   * ADR 0114: 対象の `MemoryStore` 実装が `archiveDecayed`（任意メソッド）を
   * 実装しているかどうか。**必須。**
   *
   * `supportsSupersedeWithNewMemories` と同じ判断——**省略可にしないこと。**省略できると
   * 「掃引の歯を実際に検査した」adapter と「検査していない」adapter が同じ緑色の
   * 出力になる。
   *
   * `true` なら契約の歯（`status='active'` かつ `decayFloorAt <= now` のみを対象にする、
   * `contested`/`superseded`/`forgotten`/既に `archived` な行は触らない、境界は `<=`
   * で含む、`decayFloorAt` 昇順で `limit` 件まで、`limit` ちょうど返したときだけ
   * `reachedLimit: true`、`memory_events` に `kind='archived'` が1件だけ積まれ
   * `digestSnapshot` が更新前の digest と一致する、テナント分離、対象0件でも例外を
   * 投げない）を実行する。`false` なら
   * `expect(store.archiveDecayed).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。
   */
  supportsArchiveDecayed: boolean;
  /**
   * Issue #198 / ADR 0124: 対象の `MemoryStore` 実装が `purgeMemory`（任意メソッド）を
   * 実装しているかどうか。**必須。**
   *
   * `supportsArchiveDecayed`/`supportsPurgeExpiredEvents` と同じ判断——省略可にしない。
   * `true` なら契約の歯（`forgotten` かつ未 purge のみを対象にする、`content`/`digest`
   * がトゥームストーンで上書きされ `purgedAt` が設定される、`status` は動かない、
   * `active`/`archived`/`superseded`/`contested`/既に purge 済みは
   * {@link MemoryPurgeConflictError} で弾かれる、対象が無ければ「memory not found」、
   * `memory_events` に `kind='purged'` が1件だけ積まれ `digestSnapshot` が更新前の
   * digest と一致する、テナント分離）を実行する。`false` なら
   * `expect(store.purgeMemory).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。
   */
  supportsPurgeMemory: boolean;
  /**
   * Issue #197 / ADR 0134: 対象の `MemoryStore` 実装が `markContestedPair`
   * （任意メソッド）を実装しているかどうか。**必須。**
   *
   * `supportsArchiveDecayed`/`supportsPurgeMemory` と同じ判断——省略可にしない。
   * `true` なら契約の歯（両側 `status='active'` のみを対象にする、成功すると両側が
   * `contested` になり `contestedWithId` が相互に設定される、片方でも `active` でなければ
   * {@link MemoryStatusConflictError} で弾かれ両側とも無傷、対象が無ければ
   * 「memory not found」で両側とも無傷、`first.id === second.id` は `RangeError`、
   * `memory_events` に両側1件ずつ積まれる、テナント分離）を実行する。`false` なら
   * `expect(store.markContestedPair).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。
   */
  supportsMarkContestedPair: boolean;
  /**
   * Issue #197 / ADR 0150: 対象の `MemoryStore` 実装が `resolveContestedPair`
   * （任意メソッド、`markContestedPair` の解決側）を実装しているかどうか。**必須。**
   *
   * `supportsMarkContestedPair` と同じ判断——省略可にしない。`true` なら契約の歯
   * （両側 `status='contested'` かつ相互参照が成立している場合のみを対象にする、
   * 成功すると `contestedWithId` が両側とも `null` に戻り指定した `status`
   * （`'active'`/`'superseded'`）へ更新される、`superseded` を指定した側は
   * `supersededById` も書かれる、`status !== 'contested'` または相互参照が破れていれば
   * {@link MemoryStatusConflictError} で弾かれ両側とも無傷、対象が無ければ
   * 「memory not found」で両側とも無傷、`first.id === second.id` は `RangeError`、
   * `memory_events` に両側1件ずつ積まれる、テナント分離）を実行する。`false` なら
   * `expect(store.resolveContestedPair).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。
   */
  supportsResolveContestedPair: boolean;
  /**
   * 本 PR: 対象の `MemoryStore` 実装が `restoreSupersededBy`（任意メソッド、
   * `docs/memory-model.md` §11 行15「`superseded → active`」）を実装しているかどうか。
   * **必須。**
   *
   * `supportsArchiveDecayed`/`supportsPurgeMemory`/`supportsMarkContestedPair`/
   * `supportsResolveContestedPair` と同じ判断——省略可にしない。`true` なら契約の歯
   * （`tenant_id` + `superseded_by_id` が一致し `status='superseded'` の行だけを
   * 対象にする、成功すると `status='active'`・`superseded_by_id=null` になる、
   * `memory_events` に `kind='unsuperseded'` が対象件数ぶん積まれる、
   * `status='superseded'` でない行（`archived` 等）は `superseded_by_id` が
   * 一致していても巻き込まれない、対象0件でも例外を投げない、テナント分離）を
   * 実行する。`false` なら `expect(store.restoreSupersededBy).toBeUndefined()` を
   * 積極的に assert する——`it.skip` にはしない。
   */
  supportsRestoreSupersededBy: boolean;
  /**
   * Issue #515、ADR 0237: 対象の `MemoryStore` 実装が `previewRestoreSupersededBy`
   * （任意メソッド、`restoreSupersededBy` を実際に呼ぶ**前**に群の内容を見る
   * 読み取り専用の口）を実装しているかどうか。**必須。**
   *
   * `supportsRestoreSupersededBy` と**独立した**フラグである——2つは独立した
   * 任意メソッドであり、片方だけを実装した adapter があり得る
   * （`MemoryStore.previewRestoreSupersededBy` の doc コメント参照）。`true` なら
   * 契約の歯（対象の選び方が `restoreSupersededBy` と完全に一致する、書き込みを
   * 一切起こさない、`superseded` イベントの `meta.reason` を `supersededReason` として
   * 運ぶ・無ければ `null`、対象0件でも例外を投げない、テナント分離）を実行する。
   * `false` なら `expect(store.previewRestoreSupersededBy).toBeUndefined()` を
   * 積極的に assert する——`it.skip` にはしない。
   */
  supportsPreviewRestoreSupersededBy: boolean;
  /**
   * [Issue #515](https://github.com/takecchi/mnemora/issues/515) 方向①
   * （[ADR 0258](../../../docs/decisions/0258-restore-superseded-operation-scope.md)）:
   * 対象の `MemoryStore` 実装が `restoreSupersededBy?`/`previewRestoreSupersededBy?`
   * の `filter.onlyMemoryIds`（群を「1回の操作」単位に絞る任意フィルタ）を実装して
   * いるかどうか。
   *
   * ⚠ **既存の同種フラグ8本（`supportsSupersedeWithNewMemories` 〜
   * `supportsPreviewRestoreSupersededBy`）と違い、任意である。必須にしない。**
   * [PR #524](https://github.com/takecchi/mnemora/pull/524) が
   * `supportsPreviewRestoreSupersededBy` を必須にしたことが「`@mnemora/testkit` を
   * 使う側に対して破壊的だった」と訂正された前例
   * （[ADR 0237](../../../docs/decisions/0237-restore-superseded-dry-run-preview.md)
   * 冒頭の訂正、[PR #526](https://github.com/takecchi/mnemora/pull/526)）と同じ轍を
   * 踏まない。
   *
   * - `true`: 契約の歯（`onlyMemoryIds` を渡すと積集合に絞られる、省略時は従来どおり
   *   群全体、`restoreSupersededBy?`/`previewRestoreSupersededBy?` の絞り込み結果が
   *   一致する、テナント分離、空配列で対象0件）を実行する。
   * - `false`: `onlyMemoryIds` を渡しても無視され、従来どおり群全体が対象になることを
   *   積極的に assert する——`supportsRestoreSupersededBy: false` 等の「メソッド自体が
   *   無いことを assert する」形とは違う（ここでは `restoreSupersededBy?` 自体は
   *   存在しうるため、「フィルタが効かない」ことを確認する）。
   * - **省略（`undefined`）**: この adapter に対してこの歯を検査していない、という
   *   意思表示。⛔ **黙って何も登録しない、にはしない**——常に green で終わる
   *   named `it` を1本登録し、テスト名で「検査していない」ことを明示する
   *   （`docs/decisions/0015-root-test-gate-reports-skipped-db-tests.md` と同じ規律
   *   ——走らなかったことと走って通ったことを、出力の上で区別できる形にする）。
   */
  supportsOnlyMemoryIdsFilter?: boolean | undefined;

  /**
   * Issue #201 / [ADR 0318](../../../docs/decisions/0318-taxonomy-labels.md): 対象の
   * `MemoryStore` 実装が `listLabels`/`registerLabel`（任意メソッド）を実装しているか
   * どうか。**任意**（省略可、[Issue #818](https://github.com/takecchi/mnemora/issues/818)）。
   *
   * ⚠ **[Issue #818](https://github.com/takecchi/mnemora/issues/818)**: このフィールドは
   * v1.0.0 の時点では存在しなかった。PR #717 (`ba6e5dd`) が「省略可にしない」判断で
   * **必須**として足したため、v1.0.0 の利用者の `describeMemoryStoreConformance(...)`
   * 呼び出しがコンパイルできなくなっていた——`supportsTaxonomyMode`
   * （`tenant-settings-store-conformance.ts`）と同じ壊れ方・同じ直し方。**`?` を戻し、
   * `supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates`（このファイル）と
   * 同じ3状態の書式に揃える**（クローン miku の判断——オーナーの判断ではない）。
   *
   * - `true`: 契約の歯（`tags` を持つ Memory を作ると同じ名前の `proposed` ラベルが
   *   自動でできる、同じ `tags` を複数 Memory へ使うと `proposedCount` が積み上がる、
   *   `tags` 内の重複は1 Memory につき1回だけ数える、`registerLabel` で `registered` へ
   *   昇格できる、`registerLabel` は冪等、`registered` なラベルは以後 `tags` に
   *   使われても `proposedCount` が進まない、テナント分離、`tags` が空なら何も
   *   できない）を実行する。
   * - `false`: `expect(store.listLabels).toBeUndefined()` /
   *   `expect(store.registerLabel).toBeUndefined()` を積極的に assert する——`it.skip`
   *   にはしない。
   * - **省略（`undefined`）**: この adapter に対してこの歯を検査していない、という
   *   意思表示。⛔ **黙って何も登録しない、にはしない**——`false` と同じ実装検査は
   *   行わず、常に green で終わる named `it` を1本登録して「検査していない」ことを
   *   テスト名で明示する（`supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates`
   *   と同じ規律）。
   */
  supportsLabels?: boolean | undefined;
  /**
   * Issue #372（(B) 第2段）: 対象の `MemoryStore` 実装が `findActiveByClaimKey`
   * （任意メソッド）を実装しているかどうか。**任意**（省略可、
   * [Issue #818](https://github.com/takecchi/mnemora/issues/818)）。
   *
   * ⚠ **[Issue #818](https://github.com/takecchi/mnemora/issues/818)**: このフィールドは
   * v1.0.0 の時点では存在しなかった。7987de4 (PR #745、
   * [ADR 0324](../../../docs/decisions/0324-claim-key-contested-detection.md)) が
   * `supportsLabels` と同じ「省略可にしない」判断で**必須**として足したため、v1.0.0 の
   * 呼び出しがコンパイルできなくなっていた——直し方は `supportsLabels` と同じ
   * （クローン miku の判断——オーナーの判断ではない）。
   *
   * - `true`: 契約の歯（同じ tenant・同じ subjectId・同じ claimKey・`status='active'`・
   *   `contentHash` が違う・有効期間が重なる行だけを返す、`subjectId` は `null` 同士も
   *   一致として扱う、`excludeMemoryId` に一致する行は返さない、`contentHash` が
   *   同じ行は返さない、`status` が `active` でない行は返さない、有効期間が重ならない
   *   行は返さない、テナント分離）を実行する。
   * - `false`: `expect(store.findActiveByClaimKey).toBeUndefined()` を積極的に assert
   *   する——`it.skip` にはしない。
   * - **省略（`undefined`）**: `supportsLabels` の省略時と同じ規律——常に green で
   *   終わる named `it` を1本登録し、「検査していない」ことをテスト名で明示する。
   */
  supportsFindActiveByClaimKey?: boolean | undefined;
  /**
   * Issue #933（案2、`docs/decisions/0378-*.md`）: 対象の `MemoryStore` 実装が
   * `findContestedByClaimKey`（任意メソッド）を実装しているかどうか。**任意**（省略可、
   * `supportsFindActiveByClaimKey`/`supportsLabels` と同じ3状態の規律）。
   *
   * - `true`: 契約の歯（同じ tenant・同じ subjectId・同じ claimKey・`status='contested'`・
   *   `contentHash` が違う・有効期間が重なる行だけを返す、`subjectId` は `null` 同士も
   *   一致として扱う、`excludeMemoryId` に一致する行は返さない、`contentHash` が
   *   同じ行は返さない、`status` が `contested` でない行は返さない、有効期間が重ならない
   *   行は返さない、テナント分離）を実行する——`supportsFindActiveByClaimKey: true` の
   *   歯と対になる形（`active`/`contested` が入れ替わるだけ）。
   * - `false`: `expect(store.findContestedByClaimKey).toBeUndefined()` を積極的に assert
   *   する——`it.skip` にはしない。
   * - **省略（`undefined`）**: `supportsFindActiveByClaimKey` の省略時と同じ規律——常に
   *   green で終わる named `it` を1本登録し、「検査していない」ことをテスト名で明示する。
   */
  supportsFindContestedByClaimKey?: boolean | undefined;
  /**
   * Issue #691続き（ADR 0329）: 対象の `MemoryStore` 実装が `listActiveClaimPredicates`
   * （任意メソッド）を実装しているかどうか。**任意**（省略可）。
   *
   * `supportsOnlyMemoryIdsFilter` と同じく3状態を区別する——既存の外部 adapter の
   * 呼び出しを型エラーにしないため（公開 API の追加は任意項目に限る）。`true` なら契約の歯
   * （同じ tenant・同じ subjectId・`status='active'`・claim key を持つ行から predicate を
   * 重複無く新しい順に返す、`subjectId` は `null` 同士も一致として扱う、`limit` を
   * 超えない、`status` が `active` でない行は対象外、claim key を持たない行は対象外、
   * テナント分離）を実行する。`false` なら
   * `expect(store.listActiveClaimPredicates).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。省略したときは「⚠ 未検査」の named it を1本だけ登録する。
   */
  supportsListActiveClaimPredicates?: boolean | undefined;
  /**
   * [Issue #1412](https://github.com/takecchi/mnemora/issues/1412) コメント1
   * （Issue #1238 棚卸し、[ADR 0373](../../../docs/decisions/0373-conformance-suite-issue-1412-promises.md)）:
   * 対象の `MemoryStore` 実装が `resolveOrphanedContested`（任意メソッド、Issue #825・
   * ADR 0150 追記）を実装しているかどうか。**任意**（省略可）。
   *
   * `supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates` と同じ3状態を
   * 区別する——既存の外部 adapter の呼び出しを型エラーにしないため。`true` なら
   * CAS 違反の歯（survivor が呼び出し時点で `status !== 'contested'`、または
   * `contestedWithId` が渡された値と食い違うと {@link MemoryStatusConflictError}
   * （`expectedStatus: 'contested'`）で弾かれ、無傷のまま残る）を実行する。**正常系・
   * 原子性等の他の契約はこのフラグの範囲に入らない**（ADR 0373 決めたこと3参照）。
   * `false` なら `expect(store.resolveOrphanedContested).toBeUndefined()` を積極的に
   * assert する——`it.skip` にはしない。省略したときは「⚠ 未検査」の named it を
   * 1本だけ登録する。
   */
  supportsResolveOrphanedContested?: boolean | undefined;
  /**
   * Issue #1207 / [ADR 0383](../../../docs/decisions/0383-erase-tenant.md): 対象の
   * `MemoryStore` 実装が `eraseTenant`（任意メソッド）を実装しているかどうか。**必須。**
   *
   * `supportsArchiveDecayed`/`supportsPurgeMemory`/`supportsMarkContestedPair`/
   * `supportsResolveContestedPair`/`supportsRestoreSupersededBy`/
   * `supportsPreviewRestoreSupersededBy` と同じ判断——省略可にしない。`true` なら契約の歯
   * （このテナントに属する行（memories/observations/recalls 等）を跡形なく消す、他テナント
   * は無傷のまま残る、`limit`/`reachedLimit`（保守的な近似）・呼び直せば最終的に全部消える、
   * `dryRun` で1行も変わらない、消去後に同じ tenantId を再利用して新規に作り直せる——以前の
   * データの痕跡（冪等キーの衝突等）が残らない）を実行する。`false` なら
   * `expect(store.eraseTenant).toBeUndefined()` を積極的に assert する——`it.skip` には
   * しない。
   */
  supportsEraseTenant: boolean;
  /**
   * Issue #207/#933 PR2（ADR 0381）: 対象の `MemoryStore` 実装が `markContestedGroup`
   * （任意メソッド）を実装しているかどうか。**任意**（省略可、
   * `supportsResolveOrphanedContested` と同じ3状態）。
   *
   * `true` なら契約の歯（3件以上の `active` な Memory を `contested` へ束ねる、
   * 有効期間が重なる組にだけ `memory_relations` の行を張る、既存の2者対〔穴A〕を
   * 吸収する、`members.length < 3`/重複 id は `RangeError`、CAS 違反は
   * {@link MemoryStatusConflictError}）を実行する。`false` なら
   * `expect(store.markContestedGroup).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。省略したときは「⚠ 未検査」の named it を1本だけ登録する。
   */
  supportsMarkContestedGroup?: boolean | undefined;
  /**
   * Issue #207/#933 PR2（ADR 0381）: 対象の `MemoryStore` 実装が `resolveContestedGroup`
   * （任意メソッド）を実装しているかどうか。**任意**（省略可、同じ3状態）。
   *
   * `true` なら契約の歯（`both_active`/`supersede` のどちらでも関係の行を消す、
   * CAS 違反〔`status !== 'contested'`〕は {@link MemoryStatusConflictError}）を実行
   * する。`false` なら `expect(store.resolveContestedGroup).toBeUndefined()` を
   * 積極的に assert する。省略したときは「⚠ 未検査」の named it を1本だけ登録する。
   *
   * ⚠ **この歯は `supportsMarkContestedGroup` も同時に `true` であることを前提にする**
   * （`resolveContestedPair`/`supportsResolveContestedPair` と同じ判断——群を作る手段が
   * 無いと解消の歯が組めない）。
   */
  supportsResolveContestedGroup?: boolean | undefined;
  /**
   * [ADR 0410](../../../docs/decisions/0410-extract-created-event-in-same-transaction.md)（穴 D-3）:
   * 対象の `MemoryStore` 実装が `createMemoriesWithOutboxAndEvents`（任意メソッド）を実装しているかどうか。
   * **任意**（省略可、`supportsResolveOrphanedContested` と同じ3状態）。
   *
   * `true` なら契約の歯（候補の途中で1件が保存できなくても、ほかの候補と `created`〔落とした候補の情報付き〕が揃う・
   * 冪等な再送では `created` を積まない・全候補が落ちたら投げて何も書かない／`created` の書き込みが失敗したら
   * Memory も outbox も残らない）を実行する。`created` の読み出しには `listEventsForMemory` を使う。
   * `false` なら `expect(store.createMemoriesWithOutboxAndEvents).toBeUndefined()` を積極的に assert する
   * ——`it.skip` にはしない。省略したときは「⚠ 未検査」の named it を1本だけ登録する。
   */
  supportsCreateMemoriesWithOutboxAndEvents?: boolean | undefined;
  /**
   * [ADR 0416](../../../docs/decisions/0416-created-event-same-tx-remaining-paths.md)（穴 D-3 の続き）:
   * 対象の `MemoryStore` 実装の `supersedeWithNewMemories`（任意メソッド）が、`opts.buildCreatedEvent` を受け取って
   * `created` イベントを **`news` の Memory と同じトランザクションで**積み、戻り値の `createdEventsWritten: true` で
   * 名乗るかどうか。**任意**（省略可、`supportsCreateMemoriesWithOutboxAndEvents` と同じ3状態）。
   * `supportsSupersedeWithNewMemories: false` の adapter では、`true`/`false` のどちらでも歯は登録されない
   * （メソッドが無い）。
   *
   * - `true`: 契約の歯を実行する——`created: true` の要素ごとに `created` が1件積まれる・`created: false`（冪等な再送）
   *   には積まない・`createdEventsWritten: true` で名乗る・`buildCreatedEvent` を渡さなければ名乗らず積まない・
   *   `created` の書き込みが失敗したら `news` も `supersede` も outbox も残らない。
   * - `false`: この adapter は `buildCreatedEvent` を知らない（黙って無視する）。渡しても **名乗らず**、`created` を
   *   積まないことを積極的に assert する（runtime はこのとき別の `EventStore.append` で積む）。
   * - **省略**: 検査していない、という意思表示。常に green の named `it` を1本登録し、名前で「未検査」を明示する。
   *
   * 🔴 **名乗りは原子性の証拠ではない。**この歯は「名乗る adapter が、`created` の失敗で `news`/`supersede` も
   * 巻き戻す」ことを失敗の注入で縛るが、名乗るのにトランザクションを張らない adapter を一般には見抜けない。
   */
  supportsSupersedeCreatedEvents?: boolean | undefined;
  /**
   * [ADR 0384](../../../docs/decisions/0384-digest-band-index-and-scope-aggregate-skip.md)
   * 案C: `aggregateScope(ctx, scope, { scopeAggregate: "skip" })` が、実際に件数集計の
   * 費用を払っていないことを検査するための計測フック。**任意**（省略可）——`listRelationsForMemory?`
   * と同じ理由: 「集計の費用を払ったかどうか」を見分ける手段は adapter ごとに違う
   * （Postgres なら発行した SQL 文、in-memory にはそもそも対応する概念が無い）ため、
   * 汎用の `MemoryStore` interface だけからは検査できない。
   *
   * `fn` を実行し、その間に adapter が発行した「件数集計のクエリ」の回数を返す。
   * 何を「集計クエリ」と見なすかは呼び出し側（adapter）が決めてよい——Postgres の
   * 実装は `GROUP BY subject_id`（`agg` CTE、`memory-store.ts`）を含む SQL 文の
   * 発行回数を返す（`recall.postgres.test.ts`「aggregateScope は単一の SQL 往復で
   * 完結する」と同じ計測手法）。
   *
   * 渡されたときだけ、「`scopeAggregate: "skip"` は集計クエリを1本も発行しない」歯が
   * 生成される。省略した adapter に対してこの歯は生成されない
   * （`docs/autonomy.md` ⛔ に従い `it.skip` にはしない——歯自体を作らない）。
   */
  countScopeAggregateQueries?: ((fn: () => Promise<unknown>) => Promise<number>) | undefined;
}

/**
 * `MemoryStore` の適合テスト（docs/architecture.md §5.1・§3.7）。
 *
 * ここでの契約は「型」ではなく「振る舞い」である。以下を実際に検査する:
 * - 2テナント分のデータを投入し、クロステナントの取得（get/getMany/aggregateScope/
 *   updateStatus/reinforce）がクロステナントとして扱われること（§3.7 必須契約）
 * - `createObservation` の冪等性（externalId の有無・一致/不一致の各分岐）
 * - `createMemory` の冪等性（§3.5、抽出キーの一致・不一致・sourceObservationId 無しの各分岐）
 * - `recordUsage` が実際に挿入が起きたときだけ `insertedMemoryIds` に載ること
 *   （D9・§3.5、全件新規/全件再送/部分再送/空配列の各分岐）
 * - `reinforce` / `updateStatus` の正常系と「対象が無い」異常系
 * - `updateStatusWithEvent`（ADR 0031）が status 更新とイベント追記を1つの操作として
 *   扱うこと——成功時は両方起きる、CAS に弾かれたら両方とも起きない、対象が無ければ
 *   両方とも起きない、の3分岐を「Memory の状態」と「積まれたイベント数」を並べて検査する
 * - `aggregateScope` の集計が実データを反映すること（群カウント・totalInScope・
 *   status ゲート・period フィルタ・not_indexed の各分岐、roadmap.md 段階4/5・
 *   docs/recall.md §5「スコープの外延」）
 * - `createRecall` が recallId を発行すること（段6、ADR 0008）
 */
export function describeMemoryStoreConformance(options: MemoryStoreConformanceOptions): void {
  const {
    name,
    createStore,
    listEventsForMemory,
    listRelationsForMemory,
    prepareRecallId,
    claimEmbedJobs,
    supportsSupersedeWithNewMemories,
    supportsAbortIfForgotten,
    supportsAbortIfSuperseded,
    supportsAbortIfAllConflicted,
    supportsPurgeExpiredEvents,
    supportsPurgeExpiredRecalls,
    supportsPurgeExpiredEventsByRetention,
    setEventRetention,
    supportsScrubPurged,
    seedLegacyPurgedRow,
    listPurgedEvents,
    supportsArchiveDecayed,
    supportsPurgeMemory,
    supportsMarkContestedPair,
    supportsResolveContestedPair,
    supportsRestoreSupersededBy,
    supportsPreviewRestoreSupersededBy,
    supportsOnlyMemoryIdsFilter,
    supportsLabels,
    supportsFindActiveByClaimKey,
    supportsFindContestedByClaimKey,
    supportsListActiveClaimPredicates,
    supportsResolveOrphanedContested,
    supportsEraseTenant,
    supportsMarkContestedGroup,
    supportsResolveContestedGroup,
    supportsCreateMemoriesWithOutboxAndEvents,
    supportsSupersedeCreatedEvents,
    countScopeAggregateQueries,
  } = options;

  describe(`MemoryStore conformance (${name})`, () => {
    // -------------------------------------------------------------------
    // テナント分離（docs/architecture.md §3.7）
    // -------------------------------------------------------------------

    it("2テナント分のデータを投入すると、クロステナントの get は null になる", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };

      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a" }),
      );
      await store.createMemory(ctxB, buildNewMemoryFixture({ tenantId: "tenant-b" }));

      const crossTenantRead = await store.get(ctxB, memoryA.id);
      expect(crossTenantRead).toBeNull();

      const sameTenantRead = await store.get(ctxA, memoryA.id);
      expect(sameTenantRead?.id).toBe(memoryA.id);
    });

    it("2テナント分のデータを投入すると、クロステナントの aggregateScope は0件になる", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };

      await store.createMemory(ctxA, buildNewMemoryFixture({ tenantId: "tenant-a" }));

      const aggregateB = await store.aggregateScope(ctxB, {});
      expect(aggregateB.totalInScope).toBe(0);
      expect(aggregateB.groups).toEqual([]);
    });

    it("2テナント分のデータを投入すると、クロステナントの getMany は空配列になる", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };

      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a" }),
      );

      const crossTenantRead = await store.getMany(ctxB, [memoryA.id]);
      expect(crossTenantRead).toEqual([]);
    });

    it("クロステナントの updateStatus/reinforce は対象が無いものとして失敗する", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a" }),
      );

      // ⚠ 引数なしの `.rejects.toThrow()` にしないこと。ここは**両実装が同じ種類の失敗**
      // （自分の「memory not found for tenant」）を返す経路なので、種類まで固定できる。
      // 引数なしだと、`if (!memory) throw` を消す変異が `TypeError: Cannot set properties
      // of null` を投げても緑のままになる——**実際にこの歯だけが素通ししていた**
      // （PR #29 が同じ形を直したとき、この2本は「クロステナント」なので対象から漏れていた）。
      await expect(store.updateStatus(ctxB, memoryA.id, "archived")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
      await expect(store.reinforce(ctxB, memoryA.id, new Date())).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // Issue #759 組B: `updateStatus` と同じクロステナント検査を `updateStatusWithEvent`
    // （ADR 0031）にも当てる。上の `updateStatus` の検査は`updateStatusWithEvent`の
    // UPDATE 文（tenant_id 条件）までは守っていない——実際に `packages/postgres` の
    // 実装から `WHERE tenant_id = ...` を落としても、既存の `-t updateStatusWithEvent`
    // 系テストは全て緑のままだった（手作業の変異試験で実測）。イベントが積まれていない
    // ことまで確認する——status だけ見ると、他テナントの行を書き換えた上で
    // イベントだけ積み忘れる、という別の壊れ方を見逃す。
    it("クロステナントの updateStatusWithEvent は対象が無いものとして失敗し、イベントも積まれない", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a" }),
      );

      const event: NewMemoryEvent = {
        tenantId: ctxB.tenantId,
        memoryId: memoryA.id,
        kind: "archived",
        actor: { type: "system" },
        digestSnapshot: memoryA.digest,
        sizeBeforeBytes: null,
        meta: {},
      };

      await expect(
        store.updateStatusWithEvent(ctxB, memoryA.id, "archived", {}, event),
      ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

      // tenant-a 側から見ても、status もイベントも一切変わっていない。
      const unchanged = await store.get(ctxA, memoryA.id);
      expect(unchanged?.status).toBe("active");
      const events = await listEventsForMemory(ctxA, memoryA.id);
      expect(events).toEqual([]);
    });

    // 大文字と小文字だけが違う tenantId は別のテナント（`Ctx.tenantId` は不透明な文字列で、store はこの値で行を分ける）。
    // 上の歯の2テナントは綴りがまるごと違うので、テナントの比較を大文字小文字無視にした実装でも緑になる。
    // 各歯は、自分の綴りからは見えることも確かめる（「常に隠す」実装で緑にならない対照）。
    const UPPER_CASE_TENANT: Ctx = { tenantId: "Tenant-Case" };
    const LOWER_CASE_TENANT: Ctx = { tenantId: "tenant-case" };

    it("get・getMany は、大文字小文字だけが違う tenantId の記憶を返さない（自分の綴りからは見える）", async () => {
      const store = await createStore();
      const upperMemory = await store.createMemory(
        UPPER_CASE_TENANT,
        buildNewMemoryFixture({
          tenantId: UPPER_CASE_TENANT.tenantId,
          contentHash: "tenant-case-get-upper",
        }),
      );
      const lowerMemory = await store.createMemory(
        LOWER_CASE_TENANT,
        buildNewMemoryFixture({
          tenantId: LOWER_CASE_TENANT.tenantId,
          contentHash: "tenant-case-get-lower",
        }),
      );

      expect(await store.get(LOWER_CASE_TENANT, upperMemory.id)).toBeNull();
      expect(await store.get(UPPER_CASE_TENANT, lowerMemory.id)).toBeNull();
      expect((await store.get(UPPER_CASE_TENANT, upperMemory.id))?.id).toBe(upperMemory.id);

      expect(await store.getMany(LOWER_CASE_TENANT, [upperMemory.id])).toEqual([]);
      expect(
        (await store.getMany(UPPER_CASE_TENANT, [upperMemory.id, lowerMemory.id])).map((m) => m.id),
      ).toEqual([upperMemory.id]);
    });

    it("updateStatus は、大文字小文字だけが違う tenantId の ctx からは対象が無いものとして失敗し、行を変えない", async () => {
      const store = await createStore();
      const upperMemory = await store.createMemory(
        UPPER_CASE_TENANT,
        buildNewMemoryFixture({
          tenantId: UPPER_CASE_TENANT.tenantId,
          contentHash: "tenant-case-update-status",
        }),
      );

      await expect(
        store.updateStatus(LOWER_CASE_TENANT, upperMemory.id, "archived"),
      ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);
      expect((await store.get(UPPER_CASE_TENANT, upperMemory.id))?.status).toBe("active");
    });

    it("aggregateScope は、大文字小文字だけが違う tenantId の記憶を数えない（それぞれ1件）", async () => {
      const store = await createStore();
      await store.createMemory(
        UPPER_CASE_TENANT,
        buildNewMemoryFixture({
          tenantId: UPPER_CASE_TENANT.tenantId,
          contentHash: "tenant-case-aggregate-upper",
        }),
      );
      await store.createMemory(
        LOWER_CASE_TENANT,
        buildNewMemoryFixture({
          tenantId: LOWER_CASE_TENANT.tenantId,
          contentHash: "tenant-case-aggregate-lower",
        }),
      );

      expect((await store.aggregateScope(UPPER_CASE_TENANT, {})).totalInScope).toBe(1);
      expect((await store.aggregateScope(LOWER_CASE_TENANT, {})).totalInScope).toBe(1);
    });

    it("getObservation は、大文字小文字だけが違う tenantId の Observation を返さない（自分の綴りからは見える）", async () => {
      const store = await createStore();
      const upperObservation = await store.createObservation(
        UPPER_CASE_TENANT,
        buildNewObservationFixture({ tenantId: UPPER_CASE_TENANT.tenantId }),
      );

      expect(await store.getObservation(LOWER_CASE_TENANT, upperObservation.id)).toBeNull();
      expect((await store.getObservation(UPPER_CASE_TENANT, upperObservation.id))?.id).toBe(
        upperObservation.id,
      );
    });

    it("createObservation の externalId の冪等は tenantId の綴りごとで、大文字小文字だけが違う tenantId の Observation を返さない（同じ綴りの再送は同じ Observation）", async () => {
      const store = await createStore();
      const externalId = `tenant-case-external-id-${Math.random()}`;
      const upperObservation = await store.createObservation(
        UPPER_CASE_TENANT,
        buildNewObservationFixture({ tenantId: UPPER_CASE_TENANT.tenantId, externalId }),
      );
      const lowerObservation = await store.createObservation(
        LOWER_CASE_TENANT,
        buildNewObservationFixture({ tenantId: LOWER_CASE_TENANT.tenantId, externalId }),
      );

      expect(lowerObservation.id).not.toBe(upperObservation.id);
      expect(lowerObservation.tenantId).toBe(LOWER_CASE_TENANT.tenantId);
      const resent = await store.createObservation(
        UPPER_CASE_TENANT,
        buildNewObservationFixture({ tenantId: UPPER_CASE_TENANT.tenantId, externalId }),
      );
      expect(resent.id).toBe(upperObservation.id);
      // 後から書いた側の再送も、自分の Observation を返す（先に書いた側の綴りの行へは寄らない）。
      const lowerResent = await store.createObservation(
        LOWER_CASE_TENANT,
        buildNewObservationFixture({ tenantId: LOWER_CASE_TENANT.tenantId, externalId }),
      );
      expect(lowerResent.id).toBe(lowerObservation.id);
    });

    // `Ctx` の doc「識別子は正規化せず、完全一致で比べる。… 前後の空白が違えば別の値」「`LIKE` や前方一致で別の識別子が混ざることは無い」。
    // externalId の冪等の再送は、同じ externalId を先に書いた綴り違いのテナントの行へ寄らない。先に書くのは相手の側にする
    // （再読みを `trim`・前方一致・大文字小文字無視で探す実装は、先に在る相手の行を拾う）。
    // `createObservationWithOutbox` の冪等も同じ（`createObservation` の TSDoc「`createObservationWithOutbox` も同じである」）。
    for (const how of ["createObservation", "createObservationWithOutbox"] as const) {
      // Unicode の正規化形（NFC と NFD）だけが違う組・全角半角だけが違う組も、両向きで置く。第3要素は、その組が
      // どの正規化で同じ文字列になるか（組が実際に別の符号列で、その正規化では同じになることを確かめる）。
      const spellingPairs: ReadonlyArray<readonly [string, string, ("NFC" | "NFKC")?]> = [
        ["tenant-ws", " tenant-ws"],
        [" tenant-ws ", "tenant-ws"],
        ["prefix-obs-ab", "prefix-obs"],
        ["Tenant-Obs", "tenant-obs"],
        ["tenant-caf\u00e9", "tenant-cafe\u0301", "NFC"],
        ["tenant-cafe\u0301", "tenant-caf\u00e9", "NFC"],
        ["tenant-\uff21", "tenant-A", "NFKC"],
        ["tenant-A", "tenant-\uff21", "NFKC"],
      ];
      const escapeNonAscii = (s: string) =>
        JSON.stringify(s).replace(
          /[^\x20-\x7e]/g,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
      for (const [first, owner, form] of spellingPairs) {
        it(`${how} の externalId の再送は、同じ externalId を先に書いた綴り違いの tenantId の Observation を返さない（${escapeNonAscii(first)} の後に ${escapeNonAscii(owner)}）`, async () => {
          if (form !== undefined) {
            expect(first).not.toBe(owner);
            expect(first.normalize(form)).toBe(owner.normalize(form));
          }
          const store = await createStore();
          const externalId = `tenant-spelling-external-id-${Math.random()}`;
          const create = async (tenantId: string) => {
            const input = buildNewObservationFixture({ tenantId, externalId });
            return how === "createObservation"
              ? store.createObservation({ tenantId }, input)
              : (await store.createObservationWithOutbox({ tenantId }, input, [])).observation;
          };
          const firstObservation = await create(first);
          const ownObservation = await create(owner);
          expect(ownObservation.id).not.toBe(firstObservation.id);

          const resent = await create(owner);
          expect({ id: resent.id, tenantId: resent.tenantId }).toEqual({
            id: ownObservation.id,
            tenantId: owner,
          });
        });
      }

      // 同じテナントの中でも、externalId は正規化せず完全一致で比べる（`Ctx` の doc「`observe` の `externalId`…は、
      // 大文字小文字、Unicode の正規化形（NFC と NFD）、全角半角、前後の空白が違えば別の値」）。綴りだけが違う externalId の
      // 再送は、先に書いた側の Observation を返さず、自分の Observation を作る
      const externalIdPairs: ReadonlyArray<readonly [string, string, ("NFC" | "NFKC")?]> = [
        ["external-ws", " external-ws"],
        [" external-ws ", "external-ws"],
        ["external-prefix-ab", "external-prefix"],
        ["External-Case", "external-case"],
        ["external-café", "external-café", "NFC"],
        ["external-café", "external-café", "NFC"],
        ["external-Ａ", "external-A", "NFKC"],
        ["external-A", "external-Ａ", "NFKC"],
      ];
      for (const [first, second, form] of externalIdPairs) {
        it(`${how} の再送は、同じテナントでも綴りだけが違う externalId の Observation を返さない（${escapeNonAscii(first)} の後に ${escapeNonAscii(second)}）`, async () => {
          if (form !== undefined) {
            expect(first).not.toBe(second);
            expect(first.normalize(form)).toBe(second.normalize(form));
          }
          const store = await createStore();
          const tenantId = `tenant-external-id-spelling-${Math.random()}`;
          const create = async (externalId: string) => {
            const input = buildNewObservationFixture({ tenantId, externalId });
            return how === "createObservation"
              ? store.createObservation({ tenantId }, input)
              : (await store.createObservationWithOutbox({ tenantId }, input, [])).observation;
          };
          const firstObservation = await create(first);
          const secondObservation = await create(second);
          expect(secondObservation.id).not.toBe(firstObservation.id);

          // それぞれの綴りの再送は、それぞれの Observation を返す
          expect((await create(second)).id).toBe(secondObservation.id);
          expect((await create(first)).id).toBe(firstObservation.id);
        });
      }
    }

    it("getRecall は、大文字小文字だけが違う tenantId の recall を返さない（自分の綴りからは見える）", async () => {
      const store = await createStore();
      const recallId = await store.createRecall(UPPER_CASE_TENANT, {
        tenantId: UPPER_CASE_TENANT.tenantId,
        subjectId: null,
        query: { text: "tenant-case-recall" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic" as const,
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" as const },
        explain: { stages: [] },
        returnedMemories: [],
      });

      expect(await store.getRecall(LOWER_CASE_TENANT, recallId)).toBeNull();
      expect((await store.getRecall(UPPER_CASE_TENANT, recallId))?.recallId).toBe(recallId);
    });

    // -------------------------------------------------------------------
    // createObservation の冪等性（docs/memory-model.md §10、observe() の再送）
    // -------------------------------------------------------------------

    it("createObservation は externalId が同じなら同じ Observation を返す（冪等）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const input = buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-shared" });

      const first = await store.createObservation(ctx, input);
      const second = await store.createObservation(ctx, {
        ...input,
        payload: { text: "違うペイロード（無視されるべき）" },
      });

      expect(second.id).toBe(first.id);
    });

    it("createObservation は externalId が無ければ常に新しい Observation を作る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const input = buildNewObservationFixture({ tenantId: "tenant-1", externalId: null });

      const first = await store.createObservation(ctx, input);
      const second = await store.createObservation(ctx, input);

      expect(second.id).not.toBe(first.id);
    });

    it("createObservation は externalId が異なれば別の Observation を作る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const first = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-1" }),
      );
      const second = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-2" }),
      );

      expect(second.id).not.toBe(first.id);
    });

    // -------------------------------------------------------------------
    // get / getMany（族A: 無い id は null/[] — 形式不正な id も例外を投げない）
    //
    // packages/postgres/src/mapping.ts の isUuidLike の doc コメントが定める規約:
    // 「存在しない」と「壊れた入力」を区別せずに済ませたい口では、形式チェックで
    // クエリを投げる前に判定し、DB 由来のエラーを呼び出し側に漏らさない。
    //
    // ⚠ 3つを並べて見る: 形式不正 / well-formed だが実在しない / 実在する。
    // 「常に null を返す」実装を通さないためには3番目が要る。
    // -------------------------------------------------------------------

    it("get は形式不正な id に対して例外を投げず null を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.get(ctx, "does-not-exist")).resolves.toBeNull();
    });

    it("get は well-formed だが実在しない id に対して null を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.get(ctx, NONEXISTENT_MEMORY_ID)).resolves.toBeNull();
    });

    it("get は実在する id に対して Memory を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const fetched = await store.get(ctx, memory.id);
      expect(fetched?.id).toBe(memory.id);
    });

    it("getMany は全件が形式不正なら例外を投げず空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.getMany(ctx, ["does-not-exist", "also-not-a-uuid"])).resolves.toEqual([]);
    });

    it("getMany は well-formed だが実在しない id に対して空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.getMany(ctx, [NONEXISTENT_MEMORY_ID])).resolves.toEqual([]);
    });

    it("getMany は実在する id と形式不正な id が混ざっていても、実在するほうだけを返す（形式不正なほうは静かに落ちる）", async () => {
      // ⟹ 「全部弾く」実装と「全部返す」実装の両方をこの1つで落とす。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const result = await store.getMany(ctx, [memory.id, "does-not-exist"]);
      expect(result.map((m) => m.id)).toEqual([memory.id]);
    });

    // `getMany` の doc: `ids` に同じ id が2回以上あっても、結果には1回だけ現れる（返す順序は規定しない）。
    it("getMany は ids に同じ id が2回以上あっても、結果には1回だけ返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const a = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "get-many-dup-a" }),
      );
      const b = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "get-many-dup-b" }),
      );
      const result = await store.getMany(ctx, [a.id, b.id, a.id, a.id]);
      expect(result.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    });

    // `getMany` の doc: UUID 形式の id は大文字小文字を区別しない。返る `id` の綴りは約束していないので、小文字に揃えて比べる。
    // UUID 形式でない id の扱いは約束していないので、id が UUID 形式の adapter でだけ測る。
    it("getMany は UUID 形式の id を大文字で渡しても、同じ Memory を返す", async ({ skip }) => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "get-many-uuid-upper" }),
      );
      if (!UUID_PATTERN.test(memory.id)) {
        skip("この adapter の id は UUID 形式ではない（大文字小文字の扱いは約束の外）");
      }

      const result = await store.getMany(ctx, [memory.id.toUpperCase()]);
      expect(result.map((m) => m.id.toLowerCase())).toEqual([memory.id.toLowerCase()]);
      expect(result[0]?.contentHash).toBe("get-many-uuid-upper");
    });

    // -------------------------------------------------------------------
    // Issue #1412 A8（Issue #1238 棚卸し、ADR 0373）: 渡した入力・返した値が、
    // store の中の実体と切り離されている（呼び手が後から書き換えても、store 側は
    // 変わらない／store 側の後の書き込みで、呼び手が受け取った値が遡って変わらない）。
    // `packages/testkit/src/__tests__/in-memory-return-snapshots.test.ts`（Issue #1108）が
    // fixture 単体でこの一般形を広く検査しているが、それは fixture 内部だけで完結する
    // テストであり conformance suite には出ない——ここでは代表的な口だけを、外部 adapter
    // にも課す約束として固定する。
    // -------------------------------------------------------------------

    it("createMemory は入力（tags の配列・attributes のオブジェクト・validFrom の Date）を渡した後に呼び手が書き換えても、保存した値は変わらない（Issue #1412 A8）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const validFrom = new Date("2026-01-01T00:00:00.000Z");
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        contentHash: "a8-create-input-detached",
        tags: ["original-tag"],
        attributes: { region: "jp" },
        validFrom,
      });

      const created = await store.createMemory(ctx, input);

      // 保存した直後に、呼び手の手元にある入力（配列・オブジェクト・Date）を書き換える。
      input.tags.push("mutated-by-caller");
      (input.attributes as Record<string, unknown>).region = "mutated-by-caller";
      validFrom.setTime(0);

      const reread = await store.get(ctx, created.id);
      expect(reread?.tags).toEqual(["original-tag"]);
      expect((reread?.attributes as Record<string, unknown> | undefined)?.region).toBe("jp");
      expect(reread?.validFrom?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });

    it("get が返した Memory を呼び手が書き換えても、次の get は影響を受けない（Issue #1412 A8）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "a8-get-return-detached",
          tags: ["original-tag"],
        }),
      );

      const first = await store.get(ctx, memory.id);
      expect(first).not.toBeNull();
      (first as { status: string }).status = "mutated-by-caller";
      first!.tags.push("mutated-by-caller");

      const second = await store.get(ctx, memory.id);
      expect(second?.status).toBe("active");
      expect(second?.tags).toEqual(["original-tag"]);
    });

    it("getMany が返した Memory 配列の要素を呼び手が書き換えても、次の getMany は影響を受けない（Issue #1412 A8）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "a8-getmany-return-detached",
          tags: ["original-tag"],
        }),
      );

      const first = await store.getMany(ctx, [memory.id]);
      expect(first).toHaveLength(1);
      first[0]!.tags.push("mutated-by-caller");

      const second = await store.getMany(ctx, [memory.id]);
      expect(second[0]?.tags).toEqual(["original-tag"]);
    });

    // -------------------------------------------------------------------
    // getObservation / createObservationWithOutbox（roadmap.md 段階3・transactional outbox）
    // -------------------------------------------------------------------

    it("getObservation は作成済みの Observation を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const created = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const fetched = await store.getObservation(ctx, created.id);
      expect(fetched?.id).toBe(created.id);
    });

    it("getObservation は存在しない id に対して null を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      expect(await store.getObservation(ctx, "does-not-exist")).toBeNull();
    });

    it("getObservation はクロステナントで null を返す", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const created = await store.createObservation(
        ctxA,
        buildNewObservationFixture({ tenantId: "tenant-a" }),
      );
      expect(await store.getObservation(ctxB, created.id)).toBeNull();
    });

    it("createObservationWithOutbox は新規作成時に created: true と、jobKinds ぶんの job を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const { observation, created, jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-outbox-1" }),
        ["extract"],
      );
      expect(created).toBe(true);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.kind).toBe("extract");
      expect(jobs[0]?.payload.observationId).toBe(observation.id);
      expect(jobs[0]?.tenantId).toBe("tenant-1");
    });

    it("createObservationWithOutbox は冪等な再送で created: false・jobs: [] を返す（重複ジョブを積まない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const input = buildNewObservationFixture({
        tenantId: "tenant-1",
        externalId: "ext-outbox-2",
      });

      const first = await store.createObservationWithOutbox(ctx, input, ["extract"]);
      expect(first.created).toBe(true);

      const second = await store.createObservationWithOutbox(ctx, input, ["extract"]);
      expect(second.created).toBe(false);
      expect(second.jobs).toEqual([]);
      expect(second.observation.id).toBe(first.observation.id);
    });

    /**
     * ADR 0054: `created` は、**この呼び出し自身が行を作ったか**を表す。
     *
     * 上の「冪等な再送」の歯は逐次に2回呼ぶだけなので、`created` を「呼び出しの前後で
     * store 全体の件数が増えたか」という**大域の差分**から導いている実装でも通ってしまう
     * ——逐次実行では、差分を測っている区間に他の書き込みが入らないからである。
     *
     * この歯は、その区間に**別の行の作成**を重ねる。既に存在する外部 id への再送（`dup`）と、
     * 全く新しい外部 id の作成（`fresh`）を同時に走らせると、大域の件数は `fresh` のぶん
     * だけ増える。`dup` はその増加を自分の挿入と取り違えてはならない。
     *
     * **フィクスチャは非対称にしてある**——`dup` と `fresh` は別の外部 id・別の行であり、
     * 期待値も `created`/`jobs` の両方で食い違う。件数だけを測ると「2件のうち1件が
     * created」という和が合ってしまう変異を見逃すため、**どのジョブがどの observation を
     * 指しているか**まで assert する。
     */
    it("createObservationWithOutbox は、別の行の作成が同時に起きても created を取り違えない（ADR 0054）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const dupInput = buildNewObservationFixture({
        tenantId: "tenant-1",
        externalId: "ext-adr54-existing",
      });

      const seed = await store.createObservationWithOutbox(ctx, dupInput, ["extract"]);
      expect(seed.created).toBe(true);

      const [dup, fresh] = await Promise.all([
        store.createObservationWithOutbox(ctx, dupInput, ["extract"]),
        store.createObservationWithOutbox(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-adr54-fresh" }),
          ["extract"],
        ),
      ]);

      expect({
        dupCreated: dup.created,
        dupJobs: dup.jobs.length,
        dupIsSeedRow: dup.observation.id === seed.observation.id,
        freshCreated: fresh.created,
        freshJobTargets: fresh.jobs.map((job) => job.payload.observationId),
        freshIsDistinctRow: fresh.observation.id !== seed.observation.id,
      }).toEqual({
        dupCreated: false,
        dupJobs: 0,
        dupIsSeedRow: true,
        freshCreated: true,
        freshJobTargets: [fresh.observation.id],
        freshIsDistinctRow: true,
      });
    });

    /**
     * ADR 0054 の不変条件のうち、**「判定と挿入の間に `await` を挟まない」側**を測る歯。
     *
     * 上の歯（別の行の同時作成）は「`created` を大域の件数差から導く」壊れ方を捕まえるが、
     * **判定と挿入の間に `await` 境界を入れる**壊れ方は捕まえない——鍵が違えば、
     * 事前の存在検査でも答えが合ってしまうからである。
     *
     * こちらは**同じ冪等キーを同時に2回**作らせる。判定と挿入が1つの同期区間に
     * 閉じていなければ、両方が「存在しない」を見てから両方が挿入・両方が `created: true` を
     * 返し、**同じ observation に対して `extract` ジョブが2件積まれる**（= LLM が2回叩かれる）。
     *
     * ⚠ どちらの呼び出しが作成側になるかは契約が決めていない。だから
     * **「片方だけが `created`」という非対称そのもの**を assert する（個々の呼び出しの
     * `created` を固定値と比べない）。ジョブの総数と宛先も併せて見る——件数だけだと
     * 「2件のうち1件が created」の和が合う変異を見逃す。
     */
    it("createObservationWithOutbox は、同じ冪等キーを同時に作っても created を1回しか返さない（ADR 0054）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const input = buildNewObservationFixture({
        tenantId: "tenant-1",
        externalId: "ext-adr54-race",
      });

      const [a, b] = await Promise.all([
        store.createObservationWithOutbox(ctx, input, ["extract"]),
        store.createObservationWithOutbox(ctx, input, ["extract"]),
      ]);

      const allJobs = [...a.jobs, ...b.jobs];
      expect({
        createdCount: [a.created, b.created].filter(Boolean).length,
        sameRow: a.observation.id === b.observation.id,
        totalJobs: allJobs.length,
        jobTargets: [...new Set(allJobs.map((job) => job.payload.observationId))],
        rowIsReadable: (await store.getObservation(ctx, a.observation.id))?.id,
      }).toEqual({
        createdCount: 1,
        sameRow: true,
        totalJobs: 1,
        jobTargets: [a.observation.id],
        rowIsReadable: a.observation.id,
      });
    });

    // Issue #1238 A4（#1204 の棚卸しが挙げた候補）: 上の2本の Promise.all の歯は
    // どちらも同一テナントの同時実行だけを見ており、別テナントの並行は検査していない。
    // テナント分離のキーが並行の下でも本当に効いているか（例: 同じ externalId の
    // 冪等キーがテナントをまたいで意図せず衝突しないか）を、2テナントで同じ口を
    // 並行に撃って確かめる。
    it("createObservationWithOutbox を2テナントで同じ externalId を使って並行に撃っても、テナントをまたいで created・行を取り違えない", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-concurrent-a" };
      const ctxB: Ctx = { tenantId: "tenant-concurrent-b" };
      const externalId = "ext-concurrent-tenant-race";

      const [a, b] = await Promise.all([
        store.createObservationWithOutbox(
          ctxA,
          buildNewObservationFixture({ tenantId: "tenant-concurrent-a", externalId }),
          ["extract"],
        ),
        store.createObservationWithOutbox(
          ctxB,
          buildNewObservationFixture({ tenantId: "tenant-concurrent-b", externalId }),
          ["extract"],
        ),
      ]);

      expect({
        aCreated: a.created,
        bCreated: b.created,
        sameRow: a.observation.id === b.observation.id,
        aTenant: a.observation.tenantId,
        bTenant: b.observation.tenantId,
        aJobTargets: a.jobs.map((job) => job.payload.observationId),
        bJobTargets: b.jobs.map((job) => job.payload.observationId),
      }).toEqual({
        aCreated: true,
        bCreated: true,
        sameRow: false,
        aTenant: "tenant-concurrent-a",
        bTenant: "tenant-concurrent-b",
        aJobTargets: [a.observation.id],
        bJobTargets: [b.observation.id],
      });

      // 各テナントの読み戻しに相手の行が無い。
      expect(await store.getObservation(ctxA, b.observation.id)).toBeNull();
      expect(await store.getObservation(ctxB, a.observation.id)).toBeNull();
    });

    it("createObservationWithOutbox は jobKinds が空なら job を作らない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const { created, jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
        [],
      );
      expect(created).toBe(true);
      expect(jobs).toEqual([]);
    });

    /**
     * [Issue #1237](https://github.com/takecchi/mnemora/issues/1237)「案1」: `opts.now` を
     * 渡すと、積む outbox 行の `availableAt`/`createdAt` にその値を使う——`runtime` が
     * 注入した時計（`clock.now()`）をここへ渡すことで、壁時計より過去の時計を注入しても
     * `tick` が積んだジョブを取れるようにする（`Clock` の doc コメント参照）。
     */
    it("createObservationWithOutbox は opts.now を渡すと、outbox 行の availableAt・createdAt にその値を使う", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const now = new Date("2020-01-01T00:00:00.000Z");
      const { jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-opts-now-1" }),
        ["extract"],
        { now },
      );
      expect(jobs[0]?.availableAt).toEqual(now);
      expect(jobs[0]?.createdAt).toEqual(now);
    });

    /** ⭐ 非破壊の確認: `opts` を省略すると、今日どおり壁時計になる。 */
    it("createObservationWithOutbox は opts を省略すると、outbox 行の availableAt・createdAt は壁時計になる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const startedAt = Date.now();
      const { jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-opts-now-2" }),
        ["extract"],
      );
      expect(jobs[0]!.availableAt.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(jobs[0]!.availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(jobs[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(jobs[0]!.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    /**
     * [ADR 0407](../../../docs/decisions/0407-sync-observe-extract-job-lease.md): `opts.claimedBy` を
     * 渡すと、積む outbox 行を「その名前で claim 済み」（`claimedAt` は `opts.now`、`attempts` は 1）で作る。
     * 返る `attempts` は `complete`/`fail` の `expectedAttempts` にそのまま渡せる値。省略時（上の2件）は
     * 未 claim・`attempts: 0` のまま。
     */
    it("createObservationWithOutbox は opts.claimedBy を渡すと、outbox 行を claim 済み（attempts 1）で作る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const now = new Date("2020-01-01T00:00:00.000Z");
      const { jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-opts-claimed-by-1" }),
        ["extract"],
        { now, claimedBy: "conformance-claimer" },
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.claimedBy).toBe("conformance-claimer");
      expect(jobs[0]?.claimedAt).toEqual(now);
      expect(jobs[0]?.attempts).toBe(1);
      expect(jobs[0]?.availableAt).toEqual(now);
      expect(jobs[0]?.completedAt ?? null).toBeNull();
    });

    it("createObservationWithOutbox は opts.claimedBy を省略すると、outbox 行は未 claim・attempts 0", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const { jobs } = await store.createObservationWithOutbox(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1", externalId: "ext-opts-claimed-by-2" }),
        ["extract"],
        { now: new Date("2020-01-01T00:00:00.000Z") },
      );
      expect(jobs[0]?.claimedBy ?? null).toBeNull();
      expect(jobs[0]?.claimedAt ?? null).toBeNull();
      expect(jobs[0]?.attempts).toBe(0);
    });

    // -------------------------------------------------------------------
    // createMemory の冪等性（docs/architecture.md §3.5、§5.1）
    // -------------------------------------------------------------------

    it("createMemory は同じ抽出キーに対して冪等である（重複を作らない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: "v1",
        contentHash: "same-hash",
      });

      const first = await store.createMemory(ctx, input);
      const second = await store.createMemory(ctx, {
        ...input,
        content: "違う本文（無視され、first の内容が正になるべき）",
      });

      expect(second.id).toBe(first.id);
      expect(second.content).toBe(first.content);
    });

    it("createMemory は sourceObservationId/contentHash が異なれば別の Memory を作る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observationA = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const observationB = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const first = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observationA.id,
          extractorVersion: "v1",
          contentHash: "hash-1",
        }),
      );
      const second = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observationB.id,
          extractorVersion: "v1",
          contentHash: "hash-2",
        }),
      );

      expect(second.id).not.toBe(first.id);
    });

    // Issue #1238 A3（#1146/#1135 の棚卸しが挙げた候補）: 抽出の冪等キーを区切り文字
    // （`:`）で繋いでいる実装は、区切り文字を含む値で境目がずれると衝突しうる。
    // `packages/postgres/src/__tests__/joined-string-keys.postgres.test.ts` が
    // 「testkit の InMemory」と「Postgres」を直接比べる形で既に固定していたが、
    // conformance suite 自体には歯が無かった。
    it("createMemory の冪等キーは `:` を含む extractorVersion・contentHash でも、区切りの位置が違えば別の Memory になる（区切り文字）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );

      const first = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v:x",
          contentHash: "h",
          content: "joined-key first",
        }),
      );
      const second = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v",
          contentHash: "x:h",
          content: "joined-key second",
        }),
      );

      expect(second.id).not.toBe(first.id);
      expect(second.content).toBe("joined-key second");
    });

    it("createMemory の冪等キーは `:` を含む tenantId でも別テナントの Memory を返さない（区切り文字）", async () => {
      const store = await createStore();
      const t: Ctx = { tenantId: "joined-tenant-key" };
      const o1 = await store.createObservation(
        t,
        buildNewObservationFixture({ tenantId: t.tenantId }),
      );
      const tO1: Ctx = { tenantId: `joined-tenant-key:${o1.id}` };
      const o2 = await store.createObservation(
        tO1,
        buildNewObservationFixture({ tenantId: tO1.tenantId }),
      );

      const own = await store.createMemory(
        t,
        buildNewMemoryFixture({
          tenantId: t.tenantId,
          sourceObservationId: o1.id,
          extractorVersion: `${o2.id}:v`,
          contentHash: "h",
          content: "joined-tenant own",
        }),
      );
      const other = await store.createMemory(
        tO1,
        buildNewMemoryFixture({
          tenantId: tO1.tenantId,
          sourceObservationId: o2.id,
          extractorVersion: "v",
          contentHash: "h",
          content: "joined-tenant other",
        }),
      );

      expect(other.id).not.toBe(own.id);
      expect(other.tenantId).toBe(tO1.tenantId);
      expect(other.sourceObservationId).toBe(o2.id);
    });

    it("createMemory は extractorVersion が null でも冪等である（同じ Observation・同じ contentHash で重複を作らない）", async () => {
      // docs/memory-model.md §10 の一意制約は
      //   (tenant_id, source_observation_id, extractor_version, content_hash)
      //   WHERE source_observation_id IS NOT NULL
      // だが、Postgres は既定で NULL 同士を「異なる値」として扱うため、
      // extractor_version が NULL だと**この一意制約が発火しない**。
      // 実測（PG18.6）: extractor_version = NULL で同じ行を2回入れると2行できた。
      // roadmap.md 段階3 の完了条件「同じ Observation を二重に送っても Memory が
      // 重複して作られない」が、この経路だけ静かに崩れる。
      // インメモリ実装は JS の文字列キーで null を "" に潰すため**偶然に**冪等であり、
      // この分岐を検査しない限り両実装の食い違いは見えない。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: null,
        contentHash: "hash-null-extractor",
      });

      const first = await store.createMemory(ctx, input);
      const second = await store.createMemory(ctx, input);

      expect(second.id).toBe(first.id);
    });

    it("createMemory は sourceObservationId が無い場合、同じ contentHash でも常に新しい Memory を作る（一意制約の対象外）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: null,
        extractorVersion: null,
        contentHash: "same-hash-no-source",
        provenance: { kind: "imported", batchId: "batch-1" },
      });

      const first = await store.createMemory(ctx, input);
      const second = await store.createMemory(ctx, input);

      expect(second.id).not.toBe(first.id);
    });

    // -------------------------------------------------------------------
    // validFrom/validUntil（Issue #202、ADR 0145）
    // -------------------------------------------------------------------

    it("createMemory は validFrom/validUntil を書き込み、読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const validFrom = new Date("2025-01-01T00:00:00.000Z");
      const validUntil = new Date("2025-12-31T23:59:59.000Z");

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", validFrom, validUntil }),
      );
      expect(created.validFrom?.getTime()).toBe(validFrom.getTime());
      expect(created.validUntil?.getTime()).toBe(validUntil.getTime());

      const reread = await store.get(ctx, created.id);
      expect(reread?.validFrom?.getTime()).toBe(validFrom.getTime());
      expect(reread?.validUntil?.getTime()).toBe(validUntil.getTime());
    });

    it("createMemory は validFrom/validUntil を省略すると null のまま保存・返却する（非破壊の既定値）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      expect(created.validFrom ?? null).toBeNull();
      expect(created.validUntil ?? null).toBeNull();

      const reread = await store.get(ctx, created.id);
      expect(reread?.validFrom ?? null).toBeNull();
      expect(reread?.validUntil ?? null).toBeNull();
    });

    it("createMemory は occurredAt と validFrom/validUntil を混同しない — 3つに別々の値を渡すと、別々に返る（Issue #202 受け入れ条件2）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const occurredAt = new Date("2024-06-01T00:00:00.000Z");
      const validFrom = new Date("2025-01-01T00:00:00.000Z");
      const validUntil = new Date("2025-12-31T23:59:59.000Z");

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", occurredAt, validFrom, validUntil }),
      );

      // ⚠ 3つとも異なる値であり、どの2つも取り違えていないことを個別に確かめる。
      // `occurredAt` を `validFrom`/`validUntil` へエイリアスするような実装の誤りは、
      // この歯でだけ検出できる（round-trip だけを見る歯は、同じ値を書けば通ってしまう）。
      expect(created.occurredAt?.getTime()).toBe(occurredAt.getTime());
      expect(created.validFrom?.getTime()).toBe(validFrom.getTime());
      expect(created.validUntil?.getTime()).toBe(validUntil.getTime());
      expect(created.occurredAt?.getTime()).not.toBe(created.validFrom?.getTime());
      expect(created.validFrom?.getTime()).not.toBe(created.validUntil?.getTime());

      const reread = await store.get(ctx, created.id);
      expect(reread?.occurredAt?.getTime()).toBe(occurredAt.getTime());
      expect(reread?.validFrom?.getTime()).toBe(validFrom.getTime());
      expect(reread?.validUntil?.getTime()).toBe(validUntil.getTime());
    });

    // -------------------------------------------------------------------
    // attributes（Issue #152/#153、ADR 0312）
    // -------------------------------------------------------------------

    it("createMemory は attributes を書き込み、読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", attributes: { visibility: "internal" } }),
      );
      expect(created.attributes).toEqual({ visibility: "internal" });

      const reread = await store.get(ctx, created.id);
      expect(reread?.attributes).toEqual({ visibility: "internal" });
    });

    it("createMemory は attributes を省略すると {} のまま保存・返却する（非破壊の既定値）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      expect(created.attributes ?? {}).toEqual({});

      const reread = await store.get(ctx, created.id);
      expect(reread?.attributes ?? {}).toEqual({});
    });

    it("createObservation は attributes を書き込み、読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createObservation(
        ctx,
        buildNewObservationFixture({
          tenantId: "tenant-1",
          attributes: { visibility: "internal" },
        }),
      );
      expect(created.attributes).toEqual({ visibility: "internal" });

      const reread = await store.getObservation(ctx, created.id);
      expect(reread?.attributes).toEqual({ visibility: "internal" });
    });

    it("aggregateScope は scope.attributes で絞り込める。落ちた分は totalInScope から静かに除かれる（omitted 相当の報告は無い、ADR 0312 決定6）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", attributes: { visibility: "internal" } }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "fixture-hash-2",
          attributes: { visibility: "public" },
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        attributes: { visibility: "internal" },
      });
      expect(aggregate.totalInScope).toBe(1);
    });

    it("aggregateScope の scope.attributes: 複数キーは AND", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          attributes: { visibility: "internal", region: "jp" },
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "fixture-hash-2",
          attributes: { visibility: "internal", region: "us" },
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        attributes: { visibility: "internal", region: "jp" },
      });
      expect(aggregate.totalInScope).toBe(1);
    });

    it("aggregateScope の digests（目次帯の候補）も scope.attributes で絞られる（レビュー指摘、ADR 0312 追記）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const matching = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", attributes: { visibility: "internal" } }),
      );
      const mismatching = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "fixture-hash-2",
          attributes: { visibility: "public" },
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        { attributes: { visibility: "internal" } },
        { digestBand: { limit: 10, excludeMemoryIds: [] } },
      );

      const digestIds = aggregate.digests.map((d) => d.memoryId);
      expect(digestIds).toContain(matching.id);
      expect(digestIds).not.toContain(mismatching.id);
      expect(aggregate.digestEligible.count).toBe(1);
    });

    // -------------------------------------------------------------------
    // claimKey（Issue #371、(B) 第1段。ADR 0185 決定2・決定3・決定4、ADR 0315）
    //
    // ⛔ この歯は検出を検査しない——「主張キーが書き込み・読み戻しできること」と
    // 「鍵が無い行が壊れないこと」だけを見る（#372 の範囲外）。
    // `validFrom`/`validUntil` の歯と同じ形（round-trip・省略時の既定値・他フィールドとの
    // 取り違え検出）をここでも置く。
    // -------------------------------------------------------------------

    it("createMemory は claimKey を書き込み、読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
        }),
      );
      expect(created.claimKey).toEqual({ subject: "user", predicate: "favorite_food" });

      const reread = await store.get(ctx, created.id);
      expect(reread?.claimKey).toEqual({ subject: "user", predicate: "favorite_food" });
    });

    it("createMemory は claimKey を省略すると null のまま保存・返却する（非破壊の既定値。既存の行・opt-in を使わない呼び出しが壊れない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      expect(created.claimKey ?? null).toBeNull();

      const reread = await store.get(ctx, created.id);
      expect(reread?.claimKey ?? null).toBeNull();
    });

    it("createMemory は claimKey と subjectId を混同しない — 別々の値を渡すと、別々に返る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          subjectId: "subject-abc",
          claimKey: { subject: "user", predicate: "favorite_food" },
        }),
      );

      // ⚠ `Memory.subjectId`（この記憶が誰についてか）と `claimKey.subject`
      // （主張の文法上の主語。この実験では常に `"user"` 相当）は別の軸である——
      // 取り違える実装は、`subjectId` を `claimKey.subject` へエイリアスしたり、
      // その逆をしたりする形で壊れうる。
      expect(created.subjectId).toBe("subject-abc");
      expect(created.claimKey?.subject).toBe("user");
      expect(created.subjectId).not.toBe(created.claimKey?.subject);

      const reread = await store.get(ctx, created.id);
      expect(reread?.subjectId).toBe("subject-abc");
      expect(reread?.claimKey).toEqual({ subject: "user", predicate: "favorite_food" });
    });

    it("createMemory は同じ subjectId・違う predicate の claimKey を別々に保存する（#372 の索引アクセスが区別すべき最小の対）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const first = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-claim-key-a",
          subjectId: "subject-abc",
          claimKey: { subject: "user", predicate: "favorite_food" },
        }),
      );
      const second = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-claim-key-b",
          subjectId: "subject-abc",
          claimKey: { subject: "user", predicate: "favorite_color" },
        }),
      );

      expect(first.id).not.toBe(second.id);
      expect(first.claimKey?.predicate).toBe("favorite_food");
      expect(second.claimKey?.predicate).toBe("favorite_color");
    });

    // -------------------------------------------------------------------
    // findActiveByClaimKey（Issue #372、(B) 第2段。任意メソッド）
    //
    // 判定規則（Issue #372 本文、逐語）: 同じ tenant_id・同じ subject_id・同じ主張キー・
    // 有効期間が重なる・content_hash が違う・両方 status='active' ⟹ 矛盾。
    // ここでは「規則の各項をそれぞれ落とすと結果から消える」ことを1項ずつ検査する。
    // -------------------------------------------------------------------

    if (supportsFindActiveByClaimKey === true) {
      it("同じ tenant・同じ subjectId・同じ claimKey・有効期間が重なる・content_hash が違う active な Memory を返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "find-claim-key-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "find-claim-key-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("excludeMemoryId に一致する行は返さない（自分自身を相手として見つけない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "exclude-self-a",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: "some-other-hash-not-used-by-target",
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("subjectId が null 同士でも一致として扱う", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: null,
            contentHash: "null-subject-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: null,
            contentHash: "null-subject-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: null,
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("subjectId が違えば返さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "alice",
            contentHash: "diff-subject-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "bob",
            contentHash: "diff-subject-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "alice",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("claimKey の predicate が違えば返さない（同じ subjectId でも別の主張として扱う）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "diff-predicate-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "diff-predicate-other",
            claimKey: { subject: "user", predicate: "favorite_color" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("content_hash が同じ行は返さない（内容が同じなら矛盾ではない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "same-content-hash",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "same-content-hash",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: "same-content-hash",
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("status が active でない行は返さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "status-gate-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "status-gate-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.updateStatus(ctx, other.id, "archived");

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      // 上の歯の「active でない」は archived だけ。contested は findContestedByClaimKey の側の行で、
      // `status = 'active'` の約束から外れる——取り違えやすい隣の status なので、別に測る。
      it("status が contested の行は返さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-gate-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        // ADR 0140: contested は contestedWithId 無しでは作れない。対向は別の述語にして、この問いに紛れ込ませない。
        const companion = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-gate-companion",
            claimKey: { subject: "user", predicate: "favorite_drink" },
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-gate-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
            status: "contested",
            contestedWithId: companion.id,
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("有効期間が重ならなければ返さない（去年の住所と今の住所）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "no-overlap-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2022-01-01T00:00:00.000Z"),
            validUntil: new Date("2023-01-01T00:00:00.000Z"),
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "no-overlap-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2021-01-01T00:00:00.000Z"),
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches).toEqual([]);
      });

      /**
       * ⚠ 上のテスト（target が「今」・other が「去年」）だけでは、有効期間の重なり判定を
       * 構成する2つの AND 節のうち片方だけが働いても green のままになる——
       * `target.validFrom < other.validUntil` が単独で false になる配置だからである
       * （【実測】この歯を書く過程で、`packages/postgres` の実装から2つ目の AND 節
       * （`other.validFrom < target.validUntil`）を丸ごと削る変異を通したところ、
       * 上のテストは検出できなかった）。この歯は逆向きの時系列（target が「去年」・
       * other が「今」）を置き、**もう片方の AND 節だけが false になる配置**で
       * 同じ規則を検査する——両方の節がそれぞれ実際に効いていることを、2本で初めて言える。
       */
      it("有効期間が重ならなければ返さない（逆向き: target が過去、other が現在）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "no-overlap-reversed-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2021-01-01T00:00:00.000Z"),
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "no-overlap-reversed-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2022-01-01T00:00:00.000Z"),
            validUntil: new Date("2023-01-01T00:00:00.000Z"),
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches).toEqual([]);
      });

      it("有効期間が重なれば返す（片方が無期限＝null でも重なる）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "overlap-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2024-01-01T00:00:00.000Z"),
            validUntil: null,
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "overlap-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2025-01-01T00:00:00.000Z"),
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("クロステナントの Memory は返さない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const target = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            subjectId: "user-1",
            contentHash: "cross-tenant-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            subjectId: "user-1",
            contentHash: "cross-tenant-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const matches = await store.findActiveByClaimKey!(ctxA, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      // 半開区間 `[validFrom, validUntil)`（ADR 0546。ADR 0458 の PC6 の歯。`findActiveByClaimKey` の TSDoc）。
      // 上の2本は離れた区間（去年と今）しか見ない——境界が `<` か `<=` かは、接するだけの区間でしか分からない。
      it("有効期間は半開区間——接するだけの区間（一方の validUntil と他方の validFrom が同じ時刻）は重ならず、1ms でも食い込めば重なる（両方の向き）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "half-open-existing",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2021-01-01T00:00:00.000Z"),
            validUntil: new Date("2022-01-01T00:00:00.000Z"),
          }),
        );
        const query = (validFrom: Date | null, validUntil: Date | null) =>
          store.findActiveByClaimKey!(ctx, {
            subjectId: "user-1",
            claimKey: { subject: "user", predicate: "address" },
            excludeMemoryId: NONEXISTENT_MEMORY_ID,
            contentHash: "half-open-new",
            validFrom,
            validUntil,
          });

        // 新しい側が既存の直前で終わる（validUntil === 既存の validFrom）: 重ならない。
        const touchingBefore = await query(
          new Date("2020-01-01T00:00:00.000Z"),
          new Date("2021-01-01T00:00:00.000Z"),
        );
        // 新しい側が既存の直後から始まる（validFrom === 既存の validUntil）: 重ならない。
        const touchingAfter = await query(new Date("2022-01-01T00:00:00.000Z"), null);
        // 1ms 食い込めば重なる（両端）。
        const overlappingFromAfter = await query(new Date("2021-12-31T23:59:59.999Z"), null);
        const overlappingUntilBefore = await query(
          new Date("2020-01-01T00:00:00.000Z"),
          new Date("2021-01-01T00:00:00.001Z"),
        );

        expect({
          touchingBefore: touchingBefore.length,
          touchingAfter: touchingAfter.length,
          overlappingFromAfter: overlappingFromAfter.length,
          overlappingUntilBefore: overlappingUntilBefore.length,
        }).toEqual({
          touchingBefore: 0,
          touchingAfter: 0,
          overlappingFromAfter: 1,
          overlappingUntilBefore: 1,
        });
      });
    } else if (supportsFindActiveByClaimKey === false) {
      it("findActiveByClaimKey は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.findActiveByClaimKey).toBeUndefined();
      });
    } else {
      // `supportsFindActiveByClaimKey` を省略した adapter（Issue #818）。`it.skip` に
      // しない理由は `supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates` の
      // 同じ分岐を参照。
      it(`⚠ 未検査: supportsFindActiveByClaimKey が指定されていない — adapter "${name}" に対して findActiveByClaimKey の歯は検査していない`, () => {
        expect(supportsFindActiveByClaimKey).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // findContestedByClaimKey（Issue #933 案2、`docs/decisions/0378-*.md`。任意メソッド）
    //
    // `findActiveByClaimKey` と同じ判定規則を、`status='active'` の代わりに
    // `status='contested'` の行に対して適用する。既に `contested` になった相手を、
    // 3件目以降の主張の検出に使えるようにするための口（Issue #933）。
    //
    // `status='contested'` へは `updateStatus` で直接遷移できない
    // （`ContestedWithoutCompanionError`——companion なしの contested を拒む、ADR 0134）。
    // 「相手を contested にする」ためには、必ず `markContestedPair` で相方（本題とは
    // 無関係な使い捨ての `partner`）と対にする——実運用でも `contested` に至る経路は
    // これしかない。
    // -------------------------------------------------------------------

    async function pairAsContested(
      store: MemoryStore,
      pairCtx: Ctx,
      a: { id: MemoryId; digest: string },
      b: { id: MemoryId; digest: string },
    ): Promise<void> {
      await store.markContestedPair!(
        pairCtx,
        {
          id: a.id,
          event: {
            tenantId: pairCtx.tenantId,
            memoryId: a.id,
            kind: "updated",
            actor: { type: "system" },
            digestSnapshot: a.digest,
            meta: { reason: "contested" },
          },
        },
        {
          id: b.id,
          event: {
            tenantId: pairCtx.tenantId,
            memoryId: b.id,
            kind: "updated",
            actor: { type: "system" },
            digestSnapshot: b.digest,
            meta: { reason: "contested" },
          },
        },
      );
    }

    if (supportsFindContestedByClaimKey === true) {
      it("同じ tenant・同じ subjectId・同じ claimKey・有効期間が重なる・content_hash が違う contested な Memory を返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "find-contested-claim-key-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "find-contested-claim-key-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "find-contested-claim-key-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("excludeMemoryId に一致する行は返さない（自分自身を相手として見つけない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-exclude-self-a",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-exclude-self-partner",
          }),
        );
        await pairAsContested(store, ctx, target, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: "some-other-hash-not-used-by-target",
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("subjectId が null 同士でも一致として扱う", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: null,
            contentHash: "contested-null-subject-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: null,
            contentHash: "contested-null-subject-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-null-subject-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: null,
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("subjectId が違えば返さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "alice",
            contentHash: "contested-diff-subject-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "bob",
            contentHash: "contested-diff-subject-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-diff-subject-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "alice",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("claimKey の predicate が違えば返さない（同じ subjectId でも別の主張として扱う）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-diff-predicate-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-diff-predicate-other",
            claimKey: { subject: "user", predicate: "favorite_color" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-diff-predicate-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("content_hash が同じ行は返さない（内容が同じなら矛盾ではない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-same-content-hash",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-same-content-hash",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-same-content-hash-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: "contested-same-content-hash",
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("status が contested でない行は返さない（active のまま・archived）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-status-gate-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const stillActive = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-status-gate-active",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const archived = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-status-gate-archived",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.updateStatus(ctx, archived.id, "archived");
        void stillActive;

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });

      it("有効期間が重ならなければ返さない（去年の住所と今の住所）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-no-overlap-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2022-01-01T00:00:00.000Z"),
            validUntil: new Date("2023-01-01T00:00:00.000Z"),
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-no-overlap-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2021-01-01T00:00:00.000Z"),
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-no-overlap-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches).toEqual([]);
      });

      it("有効期間が重ならなければ返さない（逆向き: target が過去、other が現在）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-no-overlap-reversed-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2021-01-01T00:00:00.000Z"),
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-no-overlap-reversed-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2022-01-01T00:00:00.000Z"),
            validUntil: new Date("2023-01-01T00:00:00.000Z"),
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "contested-no-overlap-reversed-partner",
          }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches).toEqual([]);
      });

      it("有効期間が重なれば返す（片方が無期限＝null でも重なる）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-overlap-target",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2024-01-01T00:00:00.000Z"),
            validUntil: null,
          }),
        );
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "contested-overlap-other",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2025-01-01T00:00:00.000Z"),
          }),
        );
        const partner = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "contested-overlap-partner" }),
        );
        await pairAsContested(store, ctx, other, partner);

        const matches = await store.findContestedByClaimKey!(ctx, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "address" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: target.validFrom ?? null,
          validUntil: target.validUntil ?? null,
        });
        expect(matches.map((m) => m.id)).toEqual([other.id]);
      });

      it("クロステナントの Memory は返さない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const target = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            subjectId: "user-1",
            contentHash: "contested-cross-tenant-target",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const other = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            subjectId: "user-1",
            contentHash: "contested-cross-tenant-other",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        const partner = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "contested-cross-tenant-partner",
          }),
        );
        await pairAsContested(store, ctxB, other, partner);

        const matches = await store.findContestedByClaimKey!(ctxA, {
          subjectId: "user-1",
          claimKey: { subject: "user", predicate: "favorite_food" },
          excludeMemoryId: target.id,
          contentHash: target.contentHash,
          validFrom: null,
          validUntil: null,
        });
        expect(matches).toEqual([]);
      });
    } else if (supportsFindContestedByClaimKey === false) {
      it("findContestedByClaimKey は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.findContestedByClaimKey).toBeUndefined();
      });
    } else {
      // `supportsFindContestedByClaimKey` を省略した adapter。`it.skip` にしない理由は
      // `supportsFindActiveByClaimKey` の同じ分岐を参照。
      it(`⚠ 未検査: supportsFindContestedByClaimKey が指定されていない — adapter "${name}" に対して findContestedByClaimKey の歯は検査していない`, () => {
        expect(supportsFindContestedByClaimKey).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // listActiveClaimPredicates（Issue #691続き、ADR 0329。任意メソッド）
    //
    // 契約: 同じ tenant・同じ subjectId・status='active'・claim key を持つ Memory から、
    // predicate を重複無く新しい順に、limit 件まで返す。
    // -------------------------------------------------------------------

    if (supportsListActiveClaimPredicates === true) {
      it("同じ tenant・同じ subjectId・active な Memory の predicate を、重複無く新しい順に返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-a",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-b",
            claimKey: { subject: "user", predicate: "favorite_color" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        // 同じ predicate をもう1件——重複は1つに畳まれ、この行の created_at が
        // favorite_food の代表値を更新する（下の期待順で確認する）。
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-c",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        // favorite_food の最新行（c）が favorite_color（b）より新しい ⟹ favorite_food が先。
        expect(predicates).toEqual(["favorite_food", "favorite_color"]);
      });

      it("limit を超えない件数を返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        for (const predicate of ["p1", "p2", "p3"]) {
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              subjectId: "user-1",
              contentHash: `list-predicates-limit-${predicate}`,
              claimKey: { subject: "user", predicate },
            }),
          );
          await new Promise((resolve) => setTimeout(resolve, 5));
        }

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 2,
        });
        expect(predicates).toHaveLength(2);
        expect(predicates).toEqual(["p3", "p2"]);
      });

      it("subjectId が null 同士でも一致として扱う", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: null,
            contentHash: "list-predicates-null-subject",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: null,
          limit: 10,
        });
        expect(predicates).toEqual(["favorite_food"]);
      });

      it("subjectId が違えば対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "alice",
            contentHash: "list-predicates-diff-subject",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "bob",
          limit: 10,
        });
        expect(predicates).toEqual([]);
      });

      it("status が active でない行は対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-status-gate",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );
        await store.updateStatus(ctx, memory.id, "archived");

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual([]);
      });

      // 上の歯の「active でない」は archived だけ。contested も `status = 'active'` の約束から外れる。
      it("status が contested の行は対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // ADR 0140: contested は contestedWithId 無しでは作れない。対向は claim key を持たない行にして、数に紛れ込ませない。
        const companion = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-contested-companion",
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-contested",
            claimKey: { subject: "user", predicate: "favorite_food" },
            status: "contested",
            contestedWithId: companion.id,
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual([]);
      });

      it("claim key を持たない行は対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-no-claim-key",
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual([]);
      });

      it("クロステナントの Memory は対象にしない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            subjectId: "user-1",
            contentHash: "list-predicates-cross-tenant",
            claimKey: { subject: "user", predicate: "favorite_food" },
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctxA, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual([]);
      });

      // Issue #1238 A7（#1106 の棚卸しが挙げた候補）→ ADR 0630 で向きを変えた。
      // 以前の約束: `claimKey` は主語・述語の両方が必須の型だが、書き込みの口は片方だけの値（型を破る入力）を拒まず、
      // 片方だけの claim key は「鍵なし」として扱われ、findActiveByClaimKey にも listActiveClaimPredicates にも数えられない
      // （Issue #1109、PR #1106）。
      // 今の約束（ADR 0630）: 片方だけ・空文字の claim key は、書き込みの口が**入口で拒む**（読み戻すと `MemorySchema` を
      // 通らないため）。したがって、それが listActiveClaimPredicates に現れる経路は書き込みの口の外（ADR 0630 より前に
      // 書かれた行）にしか無く、この適合テストからは作れない——その読み側の扱い（数えない）は、fixture・Fake・Postgres の
      // 実装ごとの歯が縛る。ここでは、拒まれることと、拒まれた書き込みが一覧を汚さないことを縛る。
      it("subject か predicate の片方しか無い claim key を持つ Memory は書けず、数えられない（ADR 0630。以前は書けて、数えなかった）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              subjectId: "user-1",
              contentHash: "list-predicates-subject-only",
              claimKey: { subject: "user" } as never,
            }),
          ),
        ).rejects.toThrow(/claimKey/);
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              subjectId: "user-1",
              contentHash: "list-predicates-predicate-only",
              claimKey: { predicate: "home_city" } as never,
            }),
          ),
        ).rejects.toThrow(/claimKey/);
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId: "user-1",
            contentHash: "list-predicates-complete",
            claimKey: { subject: "user", predicate: "favorite_color" },
          }),
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual(["favorite_color"]);
      });

      // ---------------------------------------------------------------
      // 同着（代表行の created_at が同じ predicate が複数ある）の並び規則。
      // 契約: 副キーは predicate の**コードポイント順の昇順**。DB の照合順序（collation）にも、
      // 行を書いた順にも、実装の内部表現（UTF-16 コード単位）にも依存しない。
      //
      // 同着の行を作る方法: 1回の `supersedeWithNewMemories`（1トランザクション。Postgres は
      // `now()` が同じになる）で作る。無い adapter は `createMemory` を続けて呼び、時計の
      // `Date` を固定して同じ `createdAt` にする（in-memory 実装は `new Date()` を書く）。
      // ---------------------------------------------------------------
      const createTiedPredicates = async (
        store: MemoryStore,
        ctx: Ctx,
        predicates: readonly string[],
        at: Date,
        tag: string,
      ): Promise<void> => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(at);
        try {
          const inputs = predicates.map((predicate, i) =>
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              subjectId: "user-1",
              contentHash: `${tag}-${i}`,
              claimKey: { subject: "user", predicate },
            }),
          );
          if (store.supersedeWithNewMemories !== undefined) {
            await store.supersedeWithNewMemories(
              ctx,
              inputs.map((input) => ({ input, jobKinds: [] })),
              [],
            );
          } else {
            for (const input of inputs) await store.createMemory(ctx, input);
          }
        } finally {
          vi.useRealTimers();
        }
      };

      it("created_at が同着の predicate は、predicate の昇順で返る（書いた順に依らない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await createTiedPredicates(
          store,
          ctx,
          ["pred_c", "pred_a", "pred_b"],
          new Date("2026-03-01T00:00:00.000Z"),
          "tie-basic",
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual(["pred_a", "pred_b", "pred_c"]);
      });

      it("同着の並びは、新しい順の大きな規則の内側にだけ効き、limit で切っても同じ先頭が残る", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await createTiedPredicates(
          store,
          ctx,
          ["b", "a"],
          new Date("2026-03-01T00:00:00.000Z"),
          "tie-older",
        );
        await createTiedPredicates(
          store,
          ctx,
          ["y", "x"],
          new Date("2026-03-02T00:00:00.000Z"),
          "tie-newer",
        );

        expect(
          await store.listActiveClaimPredicates!(ctx, { subjectId: "user-1", limit: 10 }),
        ).toEqual(["x", "y", "a", "b"]);
        expect(
          await store.listActiveClaimPredicates!(ctx, { subjectId: "user-1", limit: 3 }),
        ).toEqual(["x", "y", "a"]);
      });

      it("同着の並びは照合順序（collation）に依らず、コードポイント順である（大文字が小文字より前、UTF-16 の並びとも違う）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // コードポイント順: B(U+0042) < Z(U+005A) < _(U+005F) < a(U+0061) < é(U+00E9)
        //   < ～(U+FF5E) < 😀(U+1F600)。
        // 言語別の照合（en_US など）は `_` < a < B < Z < é のように並べる。UTF-16 のコード単位順
        // （JS の `<`）は 😀（D83D DE00）を ～（FF5E）より前に置く——どちらとも食い違う組。
        const scrambled = ["\u{1F600}", "a", "～", "Z", "é", "_", "B"];
        await createTiedPredicates(
          store,
          ctx,
          scrambled,
          new Date("2026-03-01T00:00:00.000Z"),
          "tie-codepoint",
        );

        const predicates = await store.listActiveClaimPredicates!(ctx, {
          subjectId: "user-1",
          limit: 10,
        });
        expect(predicates).toEqual(["B", "Z", "_", "a", "é", "～", "\u{1F600}"]);
      });
    } else if (supportsListActiveClaimPredicates === false) {
      it("listActiveClaimPredicates は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.listActiveClaimPredicates).toBeUndefined();
      });
    } else {
      // `supportsListActiveClaimPredicates` を省略した adapter。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter` の同じ分岐を参照。
      it(`⚠ 未検査: supportsListActiveClaimPredicates が指定されていない — adapter "${name}" に対して listActiveClaimPredicates の歯は検査していない`, () => {
        expect(supportsListActiveClaimPredicates).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // decayBaseSeq/decayFloorSeq/halfLifeRecalls（活動時計の3つ組、
    // [ADR 0165](../../../docs/decisions/0165-decay-activity-clock.md) 決めたこと3、
    // Issue #305）
    //
    // ⚠ **この3本は「前任の作業者が実際に踏んだ漏れ1」を直接検出するために置く**
    // （`InMemoryMemoryStore.createMemoryIdempotent`（`packages/testkit/src/__fixtures__/
    // in-memory-memory-store.ts`）が `decayBaseSeq`/`decayFloorSeq`/`halfLifeRecalls` を
    // 一切転記せず、型が optional なので TypeScript が黙って通してしまっていた）。
    // `validFrom`/`validUntil` の歯と同じ形（round-trip・省略時の既定値・他フィールドとの
    // 取り違え検出）をここでも置く。
    // -------------------------------------------------------------------

    it("createMemory は decayBaseSeq/decayFloorSeq/halfLifeRecalls を書き込み、読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayBaseSeq: 10,
          decayFloorSeq: 500,
          halfLifeRecalls: 360,
        }),
      );
      expect(created.decayBaseSeq).toBe(10);
      expect(created.decayFloorSeq).toBe(500);
      expect(created.halfLifeRecalls).toBe(360);

      const reread = await store.get(ctx, created.id);
      expect(reread?.decayBaseSeq).toBe(10);
      expect(reread?.decayFloorSeq).toBe(500);
      expect(reread?.halfLifeRecalls).toBe(360);
    });

    it("createMemory は decayBaseSeq/decayFloorSeq/halfLifeRecalls を省略すると null のまま保存・返却する（ADR 0165 決めたこと4）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      expect(created.decayBaseSeq ?? null).toBeNull();
      expect(created.decayFloorSeq ?? null).toBeNull();
      expect(created.halfLifeRecalls ?? null).toBeNull();

      const reread = await store.get(ctx, created.id);
      expect(reread?.decayBaseSeq ?? null).toBeNull();
      expect(reread?.decayFloorSeq ?? null).toBeNull();
      expect(reread?.halfLifeRecalls ?? null).toBeNull();
    });

    it("createMemory は decayBaseSeq/decayFloorSeq と壁時計の halfLifeHours/decayFloorAt を混同しない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const decayFloorAt = new Date("2026-06-01T00:00:00.000Z");

      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          halfLifeHours: 720,
          decayFloorAt,
          decayBaseSeq: 0,
          decayFloorSeq: 1000,
          halfLifeRecalls: 360,
        }),
      );

      // ⚠ 単位の違う4つの数値（720 / 1000 / 0 / 360）を混同していないことを個別に見る
      // ——`validFrom`/`validUntil` の歯と同じ理由（round-trip だけでは、フィールドを
      // 取り違えて代入していても「同じ値を書けば通ってしまう」ケースを見逃す）。
      expect(created.halfLifeHours).toBe(720);
      expect(created.decayFloorAt.getTime()).toBe(decayFloorAt.getTime());
      expect(created.decayBaseSeq).toBe(0);
      expect(created.decayFloorSeq).toBe(1000);
      expect(created.halfLifeRecalls).toBe(360);
    });

    // -------------------------------------------------------------------
    // listBySourceObservation（ADR 0028・runtime.reextract の前提）
    // -------------------------------------------------------------------

    it("listBySourceObservation は同じ Observation・同じ extractorVersion の Memory を列挙する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const a = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-list-a",
        }),
      );
      const b = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-list-b",
        }),
      );
      // 別の Observation・別の extractorVersion の Memory は混ざってはならない。
      const otherObservation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: otherObservation.id,
          extractorVersion: "v1",
          contentHash: "hash-list-other-observation",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v2",
          contentHash: "hash-list-other-version",
        }),
      );

      const listed = await store.listBySourceObservation(ctx, observation.id, "v1");
      expect(listed.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    });

    it("listBySourceObservation はクロステナントの Memory を返さない（テナント分離）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const observationA = await store.createObservation(
        ctxA,
        buildNewObservationFixture({ tenantId: "tenant-a" }),
      );
      await store.createMemory(
        ctxA,
        buildNewMemoryFixture({
          tenantId: "tenant-a",
          sourceObservationId: observationA.id,
          extractorVersion: "v1",
          contentHash: "hash-tenant-a",
        }),
      );

      // tenant-b からは同じ observationId を渡しても何も見えない
      // （観測そのものがテナント分離されている前提と一貫させる）。
      const listedFromB = await store.listBySourceObservation(ctxB, observationA.id, "v1");
      expect(listedFromB).toEqual([]);

      const listedFromA = await store.listBySourceObservation(ctxA, observationA.id, "v1");
      expect(listedFromA).toHaveLength(1);
    });

    it("listBySourceObservation は形式不正な observationId に対して例外を投げず空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.listBySourceObservation(ctx, "does-not-exist", "v1")).resolves.toEqual([]);
    });

    it("listBySourceObservation は well-formed だが実在しない observationId に対して空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.listBySourceObservation(ctx, randomUUID(), "v1")).resolves.toEqual([]);
    });

    // -------------------------------------------------------------------
    // listBySourceObservationAllVersions（ADR 0380・Issue #1432・runtime.reextract の
    // 「版を跨いで退けた記憶」判定の前提）
    // -------------------------------------------------------------------

    it("listBySourceObservationAllVersions は同じ Observation の Memory を extractorVersion を問わず列挙する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const v1 = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-v1",
        }),
      );
      const v2 = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v2",
          contentHash: "hash-allversions-v2",
        }),
      );
      const noVersion = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: null,
          contentHash: "hash-allversions-null",
        }),
      );
      // 別の Observation の Memory は混ざってはならない。
      const otherObservation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: otherObservation.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-other-observation",
        }),
      );

      const listed = await store.listBySourceObservationAllVersions(ctx, observation.id);
      expect(listed.map((m) => m.id).sort()).toEqual([v1.id, v2.id, noVersion.id].sort());
    });

    it("listBySourceObservationAllVersions は status を問わず返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const active = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-status-active",
        }),
      );
      const toForget = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-status-forgotten",
        }),
      );
      await store.updateStatus(ctx, toForget.id, "forgotten");
      const toArchive = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-status-archived",
        }),
      );
      await store.updateStatus(ctx, toArchive.id, "archived");

      const listed = await store.listBySourceObservationAllVersions(ctx, observation.id);
      const byId = new Map(listed.map((m) => [m.id, m.status]));
      expect(byId.get(active.id)).toBe("active");
      expect(byId.get(toForget.id)).toBe("forgotten");
      expect(byId.get(toArchive.id)).toBe("archived");
      expect(listed).toHaveLength(3);
    });

    it("listBySourceObservationAllVersions はクロステナントの Memory を返さない（テナント分離）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const observationA = await store.createObservation(
        ctxA,
        buildNewObservationFixture({ tenantId: "tenant-a" }),
      );
      await store.createMemory(
        ctxA,
        buildNewMemoryFixture({
          tenantId: "tenant-a",
          sourceObservationId: observationA.id,
          extractorVersion: "v1",
          contentHash: "hash-allversions-tenant-a",
        }),
      );

      const listedFromB = await store.listBySourceObservationAllVersions(ctxB, observationA.id);
      expect(listedFromB).toEqual([]);

      const listedFromA = await store.listBySourceObservationAllVersions(ctxA, observationA.id);
      expect(listedFromA).toHaveLength(1);
    });

    it("listBySourceObservationAllVersions は形式不正な observationId に対して例外を投げず空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(
        store.listBySourceObservationAllVersions(ctx, "does-not-exist"),
      ).resolves.toEqual([]);
    });

    it("listBySourceObservationAllVersions は well-formed だが実在しない observationId に対して空配列を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.listBySourceObservationAllVersions(ctx, randomUUID())).resolves.toEqual(
        [],
      );
    });

    // -------------------------------------------------------------------
    // createMemoryWithOutbox（roadmap.md 段階3・transactional outbox）
    // -------------------------------------------------------------------

    it("createMemoryWithOutbox は新規作成時に created: true と、jobKinds ぶんの job を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const { memory, created, jobs } = await store.createMemoryWithOutbox(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "hash-outbox-1" }),
        ["embed"],
      );
      expect(created).toBe(true);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]?.kind).toBe("embed");
      expect(jobs[0]?.payload.memoryId).toBe(memory.id);
    });

    /** [Issue #1237](https://github.com/takecchi/mnemora/issues/1237)「案1」: `createObservationWithOutbox` の同じ欄と同じ理由。 */
    it("createMemoryWithOutbox は opts.now を渡すと、outbox 行の availableAt・createdAt にその値を使う", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const now = new Date("2020-01-01T00:00:00.000Z");
      const { jobs } = await store.createMemoryWithOutbox(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "hash-opts-now-1" }),
        ["embed"],
        { now },
      );
      expect(jobs[0]?.availableAt).toEqual(now);
      expect(jobs[0]?.createdAt).toEqual(now);
    });

    /** ⭐ 非破壊の確認: `opts` を省略すると、今日どおり壁時計になる。 */
    it("createMemoryWithOutbox は opts を省略すると、outbox 行の availableAt・createdAt は壁時計になる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const startedAt = Date.now();
      const { jobs } = await store.createMemoryWithOutbox(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "hash-opts-now-2" }),
        ["embed"],
      );
      expect(jobs[0]!.availableAt.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(jobs[0]!.availableAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      expect(jobs[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(jobs[0]!.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it("createMemoryWithOutbox は抽出の冪等キーに衝突したら created: false・jobs: [] を返す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: "v1",
        contentHash: "hash-outbox-2",
      });

      const first = await store.createMemoryWithOutbox(ctx, input, ["embed"]);
      expect(first.created).toBe(true);

      const second = await store.createMemoryWithOutbox(ctx, input, ["embed"]);
      expect(second.created).toBe(false);
      expect(second.jobs).toEqual([]);
      expect(second.memory.id).toBe(first.memory.id);
    });

    /**
     * ADR 0054: `createMemoryWithOutbox` 側の同じ契約。上の
     * `createObservationWithOutbox` の歯と同じ理由・同じ形（そちらの doc を参照）。
     * こちらは冪等キーが `(sourceObservationId, extractorVersion, contentHash)` なので、
     * **同じ observation に紐づく別の contentHash** を同時に作ることで大域の件数を動かす。
     */
    it("createMemoryWithOutbox は、別の行の作成が同時に起きても created を取り違えない（ADR 0054）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const dupInput = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: "v1",
        contentHash: "hash-adr54-existing",
      });

      const seed = await store.createMemoryWithOutbox(ctx, dupInput, ["embed"]);
      expect(seed.created).toBe(true);

      const [dup, fresh] = await Promise.all([
        store.createMemoryWithOutbox(ctx, dupInput, ["embed"]),
        store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash: "hash-adr54-fresh",
          }),
          ["embed"],
        ),
      ]);

      expect({
        dupCreated: dup.created,
        dupJobs: dup.jobs.length,
        dupIsSeedRow: dup.memory.id === seed.memory.id,
        freshCreated: fresh.created,
        freshJobTargets: fresh.jobs.map((job) => job.payload.memoryId),
        freshIsDistinctRow: fresh.memory.id !== seed.memory.id,
      }).toEqual({
        dupCreated: false,
        dupJobs: 0,
        dupIsSeedRow: true,
        freshCreated: true,
        freshJobTargets: [fresh.memory.id],
        freshIsDistinctRow: true,
      });
    });

    /**
     * ADR 0054: `createMemoryWithOutbox` 側の、同じ冪等キーの同時作成
     * （上の `createObservationWithOutbox` の歯と同じ理由・同じ形。そちらの doc を参照）。
     * こちらの冪等キーは `(sourceObservationId, extractorVersion, contentHash)` である。
     * 2回積まれれば **同じ記憶に対して `embed` ジョブが重複する**（埋め込み API が2回叩かれる）。
     */
    it("createMemoryWithOutbox は、同じ冪等キーを同時に作っても created を1回しか返さない（ADR 0054）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const input = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: "v1",
        contentHash: "hash-adr54-race",
      });

      const [a, b] = await Promise.all([
        store.createMemoryWithOutbox(ctx, input, ["embed"]),
        store.createMemoryWithOutbox(ctx, input, ["embed"]),
      ]);

      const allJobs = [...a.jobs, ...b.jobs];
      expect({
        createdCount: [a.created, b.created].filter(Boolean).length,
        sameRow: a.memory.id === b.memory.id,
        totalJobs: allJobs.length,
        jobTargets: [...new Set(allJobs.map((job) => job.payload.memoryId))],
        rowIsReadable: (await store.get(ctx, a.memory.id))?.id,
      }).toEqual({
        createdCount: 1,
        sameRow: true,
        totalJobs: 1,
        jobTargets: [a.memory.id],
        rowIsReadable: a.memory.id,
      });
    });

    // -------------------------------------------------------------------
    // setEmbeddingStatus（roadmap.md 段階3の完了条件: pending → ready | failed）
    // -------------------------------------------------------------------

    it("setEmbeddingStatus は embeddingStatus を 'ready' に遷移させる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", embeddingStatus: "pending" }),
      );
      expect(memory.embeddingStatus).toBe("pending");

      const updated = await store.setEmbeddingStatus(ctx, memory.id, "ready");
      expect(updated.embeddingStatus).toBe("ready");
    });

    it("setEmbeddingStatus は embeddingStatus を 'failed' にも遷移させる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      const updated = await store.setEmbeddingStatus(ctx, memory.id, "failed");
      expect(updated.embeddingStatus).toBe("failed");
    });

    it("setEmbeddingStatus は存在しない Memory に対して失敗する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // UUID の形をした id を渡す必要がある（NONEXISTENT_MEMORY_ID 定義参照）。
      // メッセージまで固定するのは、ガード節が抜けて null 参照の TypeError に
      // すり替わっても緑のままになる事故を防ぐため（NOT_FOUND_ERROR_MESSAGE 定義参照）。
      await expect(store.setEmbeddingStatus(ctx, NONEXISTENT_MEMORY_ID, "ready")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // 族B（無い == 例外）だが、mapping.ts の isUuidLike の doc コメントが定める基準
    // 「存在しない」と「壊れた入力」を区別せずに済ませたい口にはここも当たる——
    // 形式不正な id も「対象が無い」と同じ例外（今日と同じ Error）に寄せる。
    // ⚠ 引数無しの `.rejects.toThrow()` は使わない——TypeError やドライバの
    // パースエラーもそのパターンには一致してしまい、意図した「memory not found」の
    // 分岐を検査したことにならない（NOT_FOUND_ERROR_MESSAGE 定義参照）。
    it("setEmbeddingStatus は形式不正な id に対しても『memory not found』と同じ例外を投げる（ドライバのエラーを漏らさない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.setEmbeddingStatus(ctx, "does-not-exist", "ready")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    it("⚠ setEmbeddingStatus は 'ready' を 'failed' へ巻き戻さない（ADR 0053）", async () => {
      // ⚠ `ready` は VectorStore.upsert が返った*後*にしか書かれない＝「ベクトル行が
      // 在る」の主張である。`failed` はリースを失った古いワーカーの catch からも書かれうる
      // （ADR 0032 の at-least-once）。上書きを許すと、ベクトル行が在るのに
      // embedding_status = 'failed' になり、recall が notIndexed.failed に計上して
      // 利用者に「埋め込みを疑え」と出す——それが塞ぐべき壊れ方である。
      //
      // ⚠ **例外を投げないことも歯の一部である。**唯一の `failed` の呼び出し口は
      // runtime.tick の `catch (err) { ...; throw err }` の中であり、そこで投げると
      // 元の埋め込みエラーが握り潰されて別の例外にすり替わる（ADR 0048 の reinforce と
      // 同じ理由の形）。下の `await` がそのまま通ることが、それを固定している。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", embeddingStatus: "pending" }),
      );

      const readied = await store.setEmbeddingStatus(ctx, memory.id, "ready");
      // 前提: 'ready' への遷移は実際に効いている。
      // ⚠ **この行はこの歯の捕獲力を増やしていない**（実測。PR 本文の変異 Mu4b）——
      // 下の `expect(rolledBack.embeddingStatus).toBe("ready")` は*正の*等値比較なので、
      // 実装が丸ごと壊れて何も書かなくなった場合（`pending` のまま）にも、この行が
      // 無くてもそれだけで赤くなる。この行が足しているのは**赤くなる位置**であって、
      // 赤くなるかどうかではない。⟹ 将来この歯を「巻き戻っていない」だけを見る形
      // （`.not.toBe("failed")` など）へ弱めたときに、初めてこの行が唯一の捕獲点になる。
      expect(readied.embeddingStatus).toBe("ready");

      // ⚠ プリミティブへ即座に写し取る。in-memory 実装は Map に入れた行オブジェクトへの
      // 参照をそのまま返すため、`readied`（＝行そのもの）を保持したまま後段で比べると
      // 「別の読み取り」ではなく「同じオブジェクトを2回見ている」だけになり、比較が常に
      // 真になって歯が死ぬ（reinforce の no-op の歯と同じ取り違え）。
      // **実測: この写し取りを `const readyRow = readied` へ置き換えると、`updatedAt` を
      // 触ってしまう変異が生き残る**（PR 本文の変異 Mu6''）。⟹ この行は効いている。
      const readyUpdatedAtMs = readied.updatedAt.getTime();

      // ⚠ `updatedAt` は壁時計（`new Date()`/`now()`）。2回の呼び出しは一瞬で終わるため、
      // ガードが外れて書き込んでしまう実装でもミリ秒の解像度に収まって偶然同じ値に
      // なりかねない。実際に時間を進め、「書けば必ず値が変わる」状況を作ってから
      // 「変わっていない」を確かめる。
      // **実測: この `await` を消すと、`updatedAt` を触ってしまう変異が生き残る**
      // （PR 本文の変異 Mu7）。⟹ この行は効いている。
      await new Promise((resolve) => setTimeout(resolve, 5));

      const rolledBack = await store.setEmbeddingStatus(ctx, memory.id, "failed");
      expect(rolledBack.embeddingStatus).toBe("ready");
      // 行そのものを触っていないことは updatedAt で確かめる。
      expect(rolledBack.updatedAt.getTime()).toBe(readyUpdatedAtMs);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.embeddingStatus).toBe("ready");
      expect(reread?.updatedAt.getTime()).toBe(readyUpdatedAtMs);
    });

    it("setEmbeddingStatus は 'failed' を 'ready' へ進めることは妨げない（片側だけの規則、ADR 0053）", async () => {
      // ⚠ この歯は、規則が**片側だけ**であることを固定するためにある。実装が
      // 「pending 以外からは書かない」や「ready と failed を対称に禁じる」へずれても、
      // 上の歯（'ready' を 'failed' で上書きしない）だけでは緑のままになる。
      // B が後から成功した場合（failed → ready）は正しく反映されなければならない。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", embeddingStatus: "pending" }),
      );

      const failed = await store.setEmbeddingStatus(ctx, memory.id, "failed");
      // 前提: 'failed' への遷移は実際に効いている（上の歯と同じく、捕獲力ではなく
      // 赤くなる位置を足す行である。実測は PR 本文の変異 Mu4b）。
      expect(failed.embeddingStatus).toBe("failed");
      // ⚠ 上の歯と同じ理由でプリミティブへ写し取る（参照を持ち回らない）。
      const failedUpdatedAtMs = failed.updatedAt.getTime();

      await new Promise((resolve) => setTimeout(resolve, 5));

      const readied = await store.setEmbeddingStatus(ctx, memory.id, "ready");
      expect(readied.embeddingStatus).toBe("ready");
      // 行が実際に触られたこと（no-op ではないこと）を updatedAt で確かめる。
      expect(readied.updatedAt.getTime()).toBeGreaterThan(failedUpdatedAtMs);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.embeddingStatus).toBe("ready");
    });

    // ⚠ `reinforce`/`updateStatus` には「クロステナントの…は対象が無いものとして失敗する」
    // という歯が既に在る（上の「クロステナントの updateStatus/reinforce」参照）が、
    // `setEmbeddingStatus` には同じ形の歯が無かった——実際に変異で確かめた: Postgres 実装の
    // `setEmbeddingStatus` は本体の `UPDATE` の手前に `reinforce` のような事前 `SELECT` を
    // 持たない（`isUuidLike` の形式検査だけ）ため、`UPDATE` の `WHERE` から
    // `tenant_id = ...` を落とす変異を撃つと、既存の6本はどれも赤くならなかった
    // （Issue #759 組D、PR 本文の変異記録参照）。⟹ 他テナントの Memory の embeddingStatus を
    // 書き換えられてしまう穴が、歯に守られていなかった。
    it("クロステナントの setEmbeddingStatus は対象が無いものとして失敗する", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", embeddingStatus: "pending" }),
      );

      await expect(store.setEmbeddingStatus(ctxB, memoryA.id, "ready")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );

      // 触られていないこと（tenant-b から書けてしまっていないこと）を tenant-a 側で確かめる。
      const stillPending = await store.get(ctxA, memoryA.id);
      expect(stillPending?.embeddingStatus).toBe("pending");
    });

    // -------------------------------------------------------------------
    // recordUsage（D9・docs/architecture.md §3.5「一意制約を持つ行の挿入が『実際に起きたか』で数える」）
    // -------------------------------------------------------------------

    it("recordUsage は同じ (recallId, memoryId) の再送に対して冪等である（D9）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const recallId = await prepareRecallId(ctx);

      const first = await store.recordUsage(ctx, recallId, [memory.id]);
      expect(first.insertedMemoryIds).toEqual([memory.id]);

      const second = await store.recordUsage(ctx, recallId, [memory.id]);
      expect(second.insertedMemoryIds).toEqual([]);
    });

    it("recordUsage は複数 memoryId のうち新規に挿入されたものだけを返す（部分的な再送）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memoryA = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      const memoryB = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      const recallId = await prepareRecallId(ctx);

      const first = await store.recordUsage(ctx, recallId, [memoryA.id]);
      expect(first.insertedMemoryIds).toEqual([memoryA.id]);

      // memoryA は既に記録済み、memoryB は初めて。新規に挿入されたのは memoryB だけ。
      const second = await store.recordUsage(ctx, recallId, [memoryA.id, memoryB.id]);
      expect(second.insertedMemoryIds).toEqual([memoryB.id]);
    });

    it("recordUsage は空配列に対して何も挿入しない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const recallId = await prepareRecallId(ctx);

      const result = await store.recordUsage(ctx, recallId, []);
      expect(result.insertedMemoryIds).toEqual([]);
    });

    // -------------------------------------------------------------------
    // reinforce（docs/memory-model.md §7、ADR 0010）
    // -------------------------------------------------------------------

    it("reinforce は last_reinforced_at と decay_floor_at を更新する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const before = memory.decayFloorAt.getTime();

      const reinforcedAt = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60 * 24 * 30);
      const reinforced = await store.reinforce(ctx, memory.id, reinforcedAt);

      expect(reinforced.lastReinforcedAt?.getTime()).toBe(reinforcedAt.getTime());
      expect(reinforced.decayFloorAt.getTime()).not.toBe(before);
    });

    it("⚠ reinforce は strength を動かさない（ADR 0041）", async () => {
      // **「強化」の意味は `last_reinforced_at`（＝減衰の起点が動く）と
      // `decay_floor_at` の再計算に確定している。`strength` は初期値として設定できる欄であり、
      // `reinforce` では動かない。**
      //
      // ⚠ 初期値を **1 ではない値**にしてある。1 のままだと「`strength` を 1 で上書きする」
      // 実装や「`strength` に `decay` を掛ける」実装（1×何かが 1 に見える場合）を
      // この検査が通してしまう。0.42 は他のどの既定値とも一致しない。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const initialStrength = 0.42;
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", strength: initialStrength }),
      );
      expect(memory.strength).toBeCloseTo(initialStrength, 6);

      const reinforcedAt = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60 * 24 * 30);
      const reinforced = await store.reinforce(ctx, memory.id, reinforcedAt);

      // 前提: reinforce 自体は効いている（何も起きていないなら「変わらない」は無意味な緑）。
      expect(reinforced.lastReinforcedAt?.getTime()).toBe(reinforcedAt.getTime());
      // 本題: strength は1ミリも動かない。
      expect(reinforced.strength).toBeCloseTo(initialStrength, 6);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reloaded = await store.get(ctx, memory.id);
      expect(reloaded?.strength).toBeCloseTo(initialStrength, 6);
    });

    // -------------------------------------------------------------------
    // 使用報告による強化は memory_events に書かない
    // （docs/memory-model.md §11 行4 の 2026-09-26 改訂、Issue #871）。
    // -------------------------------------------------------------------

    it("⚠ reinforce は memory_events に1行も積まない（docs/memory-model.md §11 行4、Issue #871）", async () => {
      // 「使われたか」の記録は recall_usages の行の存在で表す——監査ログに同じ事実を
      // 二重には持たない、という決定そのものを縛る。今の振る舞いの固定であり、
      // 望ましい姿の主張ではない。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const before = await listEventsForMemory(ctx, memory.id);

      const reinforcedAt = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60 * 24 * 30);
      const reinforced = await store.reinforce(ctx, memory.id, reinforcedAt);

      // 前提: reinforce 自体は効いている（何も起きていないなら「増えない」は無意味な緑）。
      expect(reinforced.lastReinforcedAt?.getTime()).toBe(reinforcedAt.getTime());

      const after = await listEventsForMemory(ctx, memory.id);
      expect(after).toHaveLength(before.length);
    });

    it("⚠ reinforceMany（任意メソッド、あれば）も memory_events に1行も積まない（Issue #874/#871）", async () => {
      const store = await createStore();
      if (typeof store.reinforceMany !== "function") {
        // 任意メソッド——実装していない adapter ではこの歯は成立しない（skip 相当）。
        return;
      }
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memoryA = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "reinforce-many-events-a" }),
      );
      const memoryB = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "reinforce-many-events-b" }),
      );
      const beforeA = await listEventsForMemory(ctx, memoryA.id);
      const beforeB = await listEventsForMemory(ctx, memoryB.id);

      const reinforcedAt = new Date(memoryA.recordedAt.getTime() + 1000 * 60 * 60 * 24 * 30);
      const [resultA, resultB] = await store.reinforceMany(
        ctx,
        [memoryA.id, memoryB.id],
        reinforcedAt,
      );

      // 前提: reinforceMany 自体は効いている。
      expect(resultA?.lastReinforcedAt?.getTime()).toBe(reinforcedAt.getTime());
      expect(resultB?.lastReinforcedAt?.getTime()).toBe(reinforcedAt.getTime());

      const afterA = await listEventsForMemory(ctx, memoryA.id);
      const afterB = await listEventsForMemory(ctx, memoryB.id);
      expect(afterA).toHaveLength(beforeA.length);
      expect(afterB).toHaveLength(beforeB.length);
    });

    it("⚠ createMemory は値域の外の strength を拒む（ADR 0078）", async () => {
      // **`strength` は `total = similarity × decay × tagMatch × freshness × strength` に
      // 掛かる係数であり、上限が無いと値を1つ大きく書いた Memory がそのテナントの想起を
      // 支配する**（ADR 0036 が `freshness` で塞いだのと同じ穴）。値域は `(0, 1]`。
      //
      // ⚠ **強制の責任は store の層に在る。**`MemorySchema` / `NewMemorySchema`（zod）は
      // `.parse()` される箇所が0件なので、型を締めても実行時には何も起きない。だから
      // 「adapter が拒むこと」を契約としてここで固定する。
      //
      // ⚠ **境界に float64 の ε を使わない。**`packages/postgres` の `strength` は `real`
      // （float4）で、`1 + Number.EPSILON` は格納時に `1.0` へ丸められて CHECK を通る
      // （実測）。一方 in-memory 実装は float64 で判定するので弾く。**ε を書くと
      // 2つの adapter が食い違い、この検査が「どちらかでしか成立しない」ものになる。**
      // ⟹ 両者が一致する `1.0001` を上限側の境界に使う（float4 でも 1 より大きいまま）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const outOfRange: Array<[string, number]> = [
        ["上限をわずかに超える", 1.0001],
        ["1 より大きい", 2],
        ["桁が違う", 1e6],
        ["ちょうど 0", 0],
        ["負", -1],
        ["NaN", Number.NaN],
        ["Infinity", Number.POSITIVE_INFINITY],
      ];

      // 🔴 **`decayFloorAt` を明示的に上書きする。**`buildNewMemoryFixture` は上書きが無いとき
      // `defaultDecayStrategy.floorAt()` で `decayFloorAt` を計算するが、`strength` が
      // `NaN` / `±Infinity` / 負だと、**`floorAt` は `RangeError` を投げる**（ADR 0496。それ以前は、`NaN` が
      // `strength <= threshold` の比較を素通りして **`Invalid Date` を返した**）。Invalid Date をそのまま渡すと
      // `packages/postgres` は **`timestamptz` 列のほうで**落ちた:
      //
      //   invalid input syntax for type timestamp with time zone: "0NaN-NaN-..."
      //
      // ⟹ **値域の歯が無くても赤くなる**（今は fixture の組み立てが `RangeError` で落ちる）。それでは「値域を
      // 検査した」ことにならないので、ここでは妥当な `decayFloorAt` を与え（与えれば `floorAt` は呼ばれない）、
      // **落ちる理由を `strength` だけに絞る。**
      const validFloorAt = new Date("2026-06-01T00:00:00.000Z");

      for (const [label, strength] of outOfRange) {
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", strength, decayFloorAt: validFloorAt }),
          ),
          `strength=${strength}（${label}）は拒まれなければならない`,
        ).rejects.toThrow();
      }

      // 前提: 値域の内側なら通る（「何を渡しても落ちる」実装を弾く）。
      // **上限ちょうど（1）を含める**——`< 1` と書いた実装をここで落とす。
      for (const strength of [1, 0.42, 1e-6]) {
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", strength }),
        );
        expect(memory.strength).toBeCloseTo(strength, 6);
      }
    });

    it("⚠ createMemory は値域の外の halfLifeHours を拒む（ADR 0125 / Issue #231）", async () => {
      // **`halfLifeHours` は `decay`/`freshness` の式 `elapsedHours / halfLifeHours` の
      // 分母である。`0`・負・`NaN`・`Infinity` はこの式を壊し、`decay` が `NaN` や
      // `+Infinity` になる**（Issue #231。実測は `isHalfLifeHoursInRange` の doc に
      // 記録した——issue 本文の「`0` で `+Infinity` になる」という記述は不正確で、
      // 実際に `+Infinity` に発散するのは負の `halfLifeHours` のときである。
      // ただしどちらにせよ拒むべき値であることは変わらない）。
      //
      // ⚠ **強制の責任は store の層に在る。**`MemorySchema` / `NewMemorySchema`（zod）の
      // `halfLifeHours: z.number().positive()` は `.parse()` される箇所が0件なので、
      // 型を締めても実行時には何も起きない（ADR 0078 実測3と同じ理由）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const outOfRange: Array<[string, number]> = [
        ["ちょうど 0", 0],
        ["負の 0", -0],
        ["負", -1],
        ["NaN", Number.NaN],
        ["Infinity", Number.POSITIVE_INFINITY],
        ["-Infinity", Number.NEGATIVE_INFINITY],
      ];

      // 🔴 `decayFloorAt` を明示的に上書きする。`buildNewMemoryFixture` は上書きが無いとき
      // `defaultDecayStrategy.floorAt()` で `decayFloorAt` を計算するが、
      // `halfLifeHours` が `NaN`/`±Infinity`/負だと `floorAt` は `RangeError` を投げる（ADR 0496。それ以前は
      // `NaN`/`Infinity` で `Invalid Date` を返した。strength 版のテスト（ADR 0078）と同じ形）。
      // Invalid Date をそのまま渡すと `packages/postgres` は `timestamptz` 列のほうで落ち、「値域の歯が無くても
      // 赤くなる」状態になる。ここでは妥当な `decayFloorAt` を与え、落ちる理由を
      // `halfLifeHours` だけに絞る。
      const validFloorAt = new Date("2026-06-01T00:00:00.000Z");

      for (const [label, halfLifeHours] of outOfRange) {
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              halfLifeHours,
              decayFloorAt: validFloorAt,
            }),
          ),
          `halfLifeHours=${halfLifeHours}（${label}）は拒まれなければならない`,
        ).rejects.toThrow();
      }

      // 前提: 値域の内側なら通る（「何を渡しても落ちる」実装を弾く）。
      // 上限は無い（有限であれば大きい値も許す）ことを `1e6` で確かめる。
      for (const halfLifeHours of [720, 1, 1e6]) {
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", halfLifeHours }),
        );
        expect(memory.halfLifeHours).toBeCloseTo(halfLifeHours, 6);
      }
    });

    it("⚠ createMemory は float4（Postgres の real 列）に収まらない halfLifeHours・halfLifeRecalls を、明示の例外で拒む（DB の生の例外にしない）", async () => {
      // 値域は `(0, ∞)` だが、Postgres の列は `real`（float4）で、`Math.fround(x)` が
      // `Infinity` か 0 になる値は入らない。どの adapter も、DB へ渡す前に「float4 に収まらない」
      // と名指しする例外で断る（メッセージに `float4` を含む）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const validFloorAt = new Date("2026-06-01T00:00:00.000Z");
      for (const [field, value] of [
        ["halfLifeHours", 1e39],
        ["halfLifeHours", 1e-50],
        ["halfLifeRecalls", 1e39],
        ["halfLifeRecalls", 1e-50],
      ] as const) {
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              decayFloorAt: validFloorAt,
              ...(field === "halfLifeRecalls" ? { decayBaseSeq: 0, decayFloorSeq: 500 } : {}),
              [field]: value,
            }),
          ),
          `${field}=${value} は float4 に収まらないと名指しして拒まれなければならない`,
        ).rejects.toThrow(FLOAT4_MESSAGE);
      }
    });

    it("reinforce は存在しない Memory に対して失敗する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // UUID の形をした id を渡す必要がある（NONEXISTENT_MEMORY_ID 定義参照）。
      // メッセージまで固定するのは、ガード節が抜けて null 参照の TypeError に
      // すり替わっても緑のままになる事故を防ぐため（NOT_FOUND_ERROR_MESSAGE 定義参照）。
      await expect(store.reinforce(ctx, NONEXISTENT_MEMORY_ID, new Date())).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // mapping.ts の isUuidLike の doc コメントが定める基準に当たる（setEmbeddingStatus と
    // 同じ理由）: 形式不正な id も「対象が無い」と同じ例外に寄せる。
    it("reinforce は形式不正な id に対しても『memory not found』と同じ例外を投げる（ドライバのエラーを漏らさない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.reinforce(ctx, "does-not-exist", new Date())).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // -------------------------------------------------------------------
    // reinforce の単調性（`PostgresMemoryStore` は ADR 0048、in-memory 実装は
    // ADR 0049 でそれに揃えた——古い `at` は減衰の起点を巻き戻さない）
    // -------------------------------------------------------------------

    it("reinforce は減衰の起点を巻き戻さない（ADR 0048/0049）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const hour = 1000 * 60 * 60;
      const early = new Date(memory.recordedAt.getTime() + hour);
      const late = new Date(memory.recordedAt.getTime() + 48 * hour);

      // 前提: 新しい at で強化すると実際に動く。これを先に固定しないと、reinforce が
      // 丸ごと壊れて何も書かなくなっても「巻き戻らない」だけを見る歯は緑のままになる。
      const forward = await store.reinforce(ctx, memory.id, late);
      expect(forward.lastReinforcedAt?.getTime()).toBe(late.getTime());
      const floorAfterLate = forward.decayFloorAt.getTime();

      // 本題: すでに late で強化済みのところへ、それより古い early を渡しても
      // last_reinforced_at/decay_floor_at は戻らない。
      const backward = await store.reinforce(ctx, memory.id, early);
      expect(backward.lastReinforcedAt?.getTime()).toBe(late.getTime());
      expect(backward.decayFloorAt.getTime()).toBe(floorAfterLate);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.lastReinforcedAt?.getTime()).toBe(late.getTime());
      expect(reread?.decayFloorAt.getTime()).toBe(floorAfterLate);
    });

    // Issue #1238 A6（#1173 の棚卸しが挙げた候補）: 上の歯は「既に late で強化済みの
    // ところへ early を渡す」形（起点は lastReinforcedAt）だけを見ており、
    // 「まだ一度も強化していない（lastReinforcedAt: null）記憶に、作成時刻より前の
    // at を渡す」形（起点は recordedAt。`InMemoryMemoryStore.reinforce` の
    // TSDoc が「起点 `lastReinforcedAt ?? recordedAt`」と書く）は検査していなかった。
    it("reinforce は未強化（lastReinforcedAt: null）の記憶に、recordedAt より前の at を渡しても起点を巻き戻さない（no-op）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      expect(memory.lastReinforcedAt ?? null).toBeNull();
      const before = new Date(memory.recordedAt.getTime() - 1000 * 60 * 60);

      const result = await store.reinforce(ctx, memory.id, before);

      // no-op: lastReinforcedAt は null のまま、decayFloorAt/updatedAt も動かない。
      expect(result.lastReinforcedAt ?? null).toBeNull();
      expect(result.decayFloorAt.getTime()).toBe(memory.decayFloorAt.getTime());
      expect(result.updatedAt.getTime()).toBe(memory.updatedAt.getTime());

      const reread = await store.get(ctx, memory.id);
      expect(reread?.lastReinforcedAt ?? null).toBeNull();
      expect(reread?.decayFloorAt.getTime()).toBe(memory.decayFloorAt.getTime());
      expect(reread?.updatedAt.getTime()).toBe(memory.updatedAt.getTime());
    });

    it("⚠ reinforce は同じ at をもう一度渡すと no-op である（狭義の `<` の境界、ADR 0048/0049）", async () => {
      // ⚠ ここが `<` と `<=` の境界である。`<=` にすると同じ値を書き直すだけなので、
      // last_reinforced_at と decay_floor_at だけを見ていては区別が付かない
      // （どちらも同じ値になる）。区別が付くのは updated_at だけ——「べき等」を
      // 「同じ値になる」ではなく「行を触らない」の意味で固定する
      // （`packages/postgres/src/__tests__/memory-store-reinforce-monotonicity.test.ts`
      // の同種の歯と同じ形）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const hour = 1000 * 60 * 60;
      // 既定値（null）ではない、具体的な起点を先に作ってから境界を検査する。
      const at = new Date(memory.recordedAt.getTime() + 48 * hour);

      const first = await store.reinforce(ctx, memory.id, at);
      // 前提: 1回目は実際に効いている。
      expect(first.lastReinforcedAt?.getTime()).toBe(at.getTime());
      // ⚠ プリミティブへ即座に写し取る。in-memory 実装は Map に入れた行オブジェクトへの
      // 参照をそのまま返すため、`first` を後段の再代入まで保持すると「別の読み取り」では
      // なく「同じオブジェクトを2回見ている」だけになり、比較が常に真になって歯が死ぬ
      // （実際にこの取り違えで変異が生き残ることを確認した上での書き方）。
      const firstDecayFloorAt = first.decayFloorAt.getTime();
      const firstUpdatedAt = first.updatedAt.getTime();

      // ⚠ `updatedAt` は壁時計を使う（`new Date()`/`now()`）。in-memory の2回の呼び出しは
      // 同期的に一瞬で終わるため、ガードが外れて2回目も書き込んでしまう実装であっても、
      // 解像度（ミリ秒）の中に収まって偶然同じ値になりかねない——それでは境界を検査した
      // ことにならない。実際に時間を進めてから2回目を呼び、「書けば必ず値が変わる」
      // 状況を作ってから「変わっていない」を確かめる。
      await new Promise((resolve) => setTimeout(resolve, 5));

      const again = await store.reinforce(ctx, memory.id, at);
      expect(again.lastReinforcedAt?.getTime()).toBe(at.getTime());
      expect(again.decayFloorAt.getTime()).toBe(firstDecayFloorAt);
      // 行そのものを触っていないことは updatedAt で確かめる。
      expect(again.updatedAt.getTime()).toBe(firstUpdatedAt);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.updatedAt.getTime()).toBe(firstUpdatedAt);
    });

    // -------------------------------------------------------------------
    // reinforce と活動時計（`ReinforceOptions.nowSeq`、[ADR 0165]
    // (../../../docs/decisions/0165-decay-activity-clock.md) 決めたこと16）
    //
    // ⚠ **この4本は「reinforce に活動時計の『いま』を渡す口が無かった穴」を直接検出する
    // ために置く。**穴が塞がれる前は、強化しても decayBaseSeq/decayFloorSeq が
    // 一切動かなかった（'activity' のテナントでは reinforce が忘却ゲートに対して
    // 完全な no-op になっていた）。
    // -------------------------------------------------------------------

    it("reinforce は opts.nowSeq を渡すと、halfLifeRecalls を持つ Memory の decayBaseSeq/decayFloorSeq を進める（ADR 0165 決めたこと16）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayBaseSeq: 0,
          decayFloorSeq: 10,
          halfLifeRecalls: 360,
        }),
      );
      const nowSeq = 1000;
      const at = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60);

      const reinforced = await store.reinforce(ctx, memory.id, at, { nowSeq });

      const expectedDecayFloorSeq = defaultActivityDecayStrategy.floorAt({
        baseSeq: nowSeq,
        strength: memory.strength,
        halfLifeRecalls: memory.halfLifeRecalls!,
      });
      expect(reinforced.decayBaseSeq).toBe(nowSeq);
      expect(reinforced.decayFloorSeq).toBe(expectedDecayFloorSeq);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.decayBaseSeq).toBe(nowSeq);
      expect(reread?.decayFloorSeq).toBe(expectedDecayFloorSeq);
    });

    it("⚠ reinforce は opts.nowSeq を省略すると decayBaseSeq/decayFloorSeq/halfLifeRecalls を据え置く（穴の回帰。黙って 0 として扱わない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayBaseSeq: 5,
          decayFloorSeq: 500,
          halfLifeRecalls: 360,
        }),
      );

      // 3引数呼び出し（opts を渡さない。既存の全呼び出しがこの形）。
      const reinforced = await store.reinforce(
        ctx,
        memory.id,
        new Date(memory.recordedAt.getTime() + 1000 * 60 * 60),
      );
      expect(reinforced.decayBaseSeq).toBe(5);
      expect(reinforced.decayFloorSeq).toBe(500);
      expect(reinforced.halfLifeRecalls).toBe(360);

      // opts は渡すが nowSeq だけ省略した場合も同じ——「opts 自体の有無」ではなく
      // 「nowSeq の有無」で分岐することを確かめる。
      const reinforcedAgain = await store.reinforce(
        ctx,
        memory.id,
        new Date(memory.recordedAt.getTime() + 2000 * 60 * 60),
        {},
      );
      expect(reinforcedAgain.decayBaseSeq).toBe(5);
      expect(reinforcedAgain.decayFloorSeq).toBe(500);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.decayBaseSeq).toBe(5);
      expect(reread?.decayFloorSeq).toBe(500);
    });

    it("reinforce は halfLifeRecalls を持たない Memory では opts.nowSeq を渡しても活動時計側に触れない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      // 前提: この Memory はそもそも活動時計を使っていない。
      expect(memory.halfLifeRecalls ?? null).toBeNull();

      const reinforced = await store.reinforce(
        ctx,
        memory.id,
        new Date(memory.recordedAt.getTime() + 1000 * 60 * 60),
        { nowSeq: 1000 },
      );
      expect(reinforced.decayBaseSeq ?? null).toBeNull();
      expect(reinforced.decayFloorSeq ?? null).toBeNull();
      expect(reinforced.halfLifeRecalls ?? null).toBeNull();
    });

    it("reinforce は opts.nowSeq を渡しても、壁時計側（lastReinforcedAt/decayFloorAt）の更新は従来どおり（回帰）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayBaseSeq: 0,
          decayFloorSeq: 10,
          halfLifeRecalls: 360,
        }),
      );
      const at = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60);

      const reinforced = await store.reinforce(ctx, memory.id, at, { nowSeq: 1000 });

      const expectedDecayFloorAt = defaultDecayStrategy.floorAt({
        recordedAt: memory.recordedAt,
        lastReinforcedAt: at,
        strength: memory.strength,
        halfLifeHours: memory.halfLifeHours,
      });
      expect(reinforced.lastReinforcedAt?.getTime()).toBe(at.getTime());
      expect(reinforced.decayFloorAt.getTime()).toBe(expectedDecayFloorAt.getTime());
    });

    it("⚠ reinforce は同じ at をもう一度渡すと、opts.nowSeq が進んでいても活動時計側を動かさない（2軸を同じ WHERE で守る、ADR 0048/0165。Issue #730）", async () => {
      // ⚠ これは修正ではなく、今の契約を固定する歯である。活動時計側の3列は壁時計の
      // `at` と同じ条件（狭義の `<`）で守られる——「seq が進んだから活動時計側だけ書く」
      // 実装は2軸の起点をずらすので、この契約の下では誤り（`MemoryStore.reinforce` の doc）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayBaseSeq: 0,
          decayFloorSeq: 10,
          halfLifeRecalls: 360,
        }),
      );
      const at = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60);
      const firstSeq = 1000;
      const secondSeq = 2000;

      const first = await store.reinforce(ctx, memory.id, at, { nowSeq: firstSeq });
      // 前提: 1回目は活動時計側も実際に進めている。
      expect(first.decayBaseSeq).toBe(firstSeq);
      // ⚠ プリミティブへ即座に写し取る（上の「同じ at は no-op」の歯と同じ理由——in-memory
      // 実装は行オブジェクトへの参照を返すので、保持すると同じオブジェクトを2回見るだけになる）。
      const firstDecayFloorSeq = first.decayFloorSeq;
      const firstUpdatedAt = first.updatedAt.getTime();
      // 書けば必ず updatedAt が変わる状況を作る（上の歯と同じ理由）。
      await new Promise((resolve) => setTimeout(resolve, 5));

      const again = await store.reinforce(ctx, memory.id, at, { nowSeq: secondSeq });
      expect(again.decayBaseSeq).toBe(firstSeq);
      expect(again.decayFloorSeq).toBe(firstDecayFloorSeq);
      expect(again.halfLifeRecalls).toBe(360);
      expect(again.updatedAt.getTime()).toBe(firstUpdatedAt);

      // 読み直しても同じ（返り値だけを繕う実装を弾く）。
      const reread = await store.get(ctx, memory.id);
      expect(reread?.decayBaseSeq).toBe(firstSeq);
      expect(reread?.decayFloorSeq).toBe(firstDecayFloorSeq);
      expect(reread?.updatedAt.getTime()).toBe(firstUpdatedAt);
    });

    // -------------------------------------------------------------------
    // reinforce と活動時計 — `ReinforceOptions.addOwnSubjectSeq`（行ごとの解決）
    // ([ADR 0394](../../../docs/decisions/0394-activity-clock-writes-use-memorys-own-subject.md)、
    // ADR 0353 の負債1の解消）
    //
    // ⚠ **`nowSeq` はテナントのカウンタ `T` だけを渡し、store が強化される Memory 自身の
    // subject の `S_x`（`createRecall({ advanceActivityClock: { scope: "subject", subjectId } })`
    // が進める `tenant_subject_activity`）を行ごとに足す。**呼び出し側が `ctx.subjectId` の
    // `S_x` を先に足して全件へ配る形だと、`ctx` と Memory の subject がずれたとき、読む側
    // （行ごとに自身の `S_x` を足す）と食い違う起点が書かれる。
    // -------------------------------------------------------------------

    /** T=10・S_alice=7・S_bob=20 の状態を作る。`S` だけを進め、`T` は呼び出し側が `nowSeq` で渡す。 */
    async function seedSubjectCounters(store: MemoryStore, ctx: Ctx): Promise<void> {
      for (const [subjectId, n] of [
        ["alice", 7],
        ["bob", 20],
      ] as const) {
        for (let i = 0; i < n; i += 1) {
          await store.createRecall(ctx, {
            tenantId: ctx.tenantId,
            subjectId,
            query: { text: "fixture" },
            budget: null,
            omitted: [],
            usage: {
              chars: 0,
              estimatedTokens: 0,
              counter: "heuristic" as const,
              byTier: { full: 0, digest: 0, index: 0 },
              indexChars: 0,
            },
            indexBand: { groups: [], totalInScope: 0, countKind: "exact" as const },
            explain: { stages: [] },
            returnedMemories: [],
            advanceActivityClock: { scope: "subject", subjectId },
          });
        }
      }
    }

    const OWN_SUBJECT_T = 10;
    const OWN_SUBJECT_EXPECTED_NOW = { alice: 17, bob: 30, none: 10, unseen: 10 } as const;

    function ownSubjectFloor(baseSeq: number): number {
      return defaultActivityDecayStrategy.floorAt({
        baseSeq,
        strength: 1,
        halfLifeRecalls: 360,
      });
    }

    async function memoryForOwnSubject(
      store: MemoryStore,
      ctx: Ctx,
      subjectId: string | null,
      hash: string,
    ): Promise<Memory> {
      return store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: ctx.tenantId,
          contentHash: hash,
          subjectId,
          strength: 1,
          decayBaseSeq: 0,
          decayFloorSeq: 10,
          halfLifeRecalls: 360,
        }),
      );
    }

    it("reinforce は addOwnSubjectSeq: true で、強化される Memory 自身の subject の S_x を nowSeq(T) に足して起点にする（ADR 0394）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq?.() !== true) {
        // 任意の宣言（ADR 0394）——宣言しない adapter には runtime が今までどおりの値を渡すので、この歯は成立しない（skip 相当）。
        return;
      }
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, ctx);
      const expectations = [
        ["alice", "alice", OWN_SUBJECT_EXPECTED_NOW.alice],
        ["bob", "bob", OWN_SUBJECT_EXPECTED_NOW.bob],
        // 主題なしの記憶は T のみ。
        [null, "none", OWN_SUBJECT_EXPECTED_NOW.none],
        // subject カウンタの行が無い subject も T のみ（S_x = 0）。
        ["carol", "unseen", OWN_SUBJECT_EXPECTED_NOW.unseen],
      ] as const;
      for (const [subjectId, label, expected] of expectations) {
        const memory = await memoryForOwnSubject(store, ctx, subjectId, `own-subject-${label}`);
        const at = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60);
        const reinforced = await store.reinforce(ctx, memory.id, at, {
          nowSeq: OWN_SUBJECT_T,
          addOwnSubjectSeq: true,
        });
        expect(reinforced.decayBaseSeq).toBe(expected);
        expect(reinforced.decayFloorSeq).toBe(ownSubjectFloor(expected));
        // 読み直しても同じ（返り値だけを繕う実装を弾く）。
        const reread = await store.get(ctx, memory.id);
        expect(reread?.decayBaseSeq).toBe(expected);
        expect(reread?.decayFloorSeq).toBe(ownSubjectFloor(expected));
      }
    });

    it("reinforce は ctx の subjectId に関わらず、Memory 自身の subject の S_x を足す（ctx=bob で alice の記憶、ctx に subject 無しで bob の記憶）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq?.() !== true) {
        // 任意の宣言（ADR 0394）——宣言しない adapter には runtime が今までどおりの値を渡すので、この歯は成立しない（skip 相当）。
        return;
      }
      const tenantCtx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, tenantCtx);
      const alice = await memoryForOwnSubject(store, tenantCtx, "alice", "own-subject-ctx-a");
      const bob = await memoryForOwnSubject(store, tenantCtx, "bob", "own-subject-ctx-b");
      const at = new Date(alice.recordedAt.getTime() + 1000 * 60 * 60);

      const reinforcedAlice = await store.reinforce(
        { tenantId: "tenant-1", subjectId: "bob" },
        alice.id,
        at,
        { nowSeq: OWN_SUBJECT_T, addOwnSubjectSeq: true },
      );
      const reinforcedBob = await store.reinforce(tenantCtx, bob.id, at, {
        nowSeq: OWN_SUBJECT_T,
        addOwnSubjectSeq: true,
      });

      expect(reinforcedAlice.decayBaseSeq).toBe(OWN_SUBJECT_EXPECTED_NOW.alice);
      expect(reinforcedBob.decayBaseSeq).toBe(OWN_SUBJECT_EXPECTED_NOW.bob);
    });

    it("reinforceMany は同じ opts（addOwnSubjectSeq: true）を全件に適用しつつ、行ごとに自身の subject の S_x を足す（ADR 0394）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq?.() !== true) {
        // 任意の宣言（ADR 0394）——宣言しない adapter には runtime が今までどおりの値を渡すので、この歯は成立しない（skip 相当）。
        return;
      }
      if (typeof store.reinforceMany !== "function") {
        // 任意メソッド——実装していない adapter ではこの歯は成立しない（skip 相当）。
        return;
      }
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, ctx);
      const alice = await memoryForOwnSubject(store, ctx, "alice", "own-subject-many-a");
      const bob = await memoryForOwnSubject(store, ctx, "bob", "own-subject-many-b");
      const none = await memoryForOwnSubject(store, ctx, null, "own-subject-many-n");
      const at = new Date(alice.recordedAt.getTime() + 1000 * 60 * 60);

      const results = await store.reinforceMany(ctx, [alice.id, bob.id, none.id], at, {
        nowSeq: OWN_SUBJECT_T,
        addOwnSubjectSeq: true,
      });

      expect(results.map((m) => m.decayBaseSeq)).toEqual([
        OWN_SUBJECT_EXPECTED_NOW.alice,
        OWN_SUBJECT_EXPECTED_NOW.bob,
        OWN_SUBJECT_EXPECTED_NOW.none,
      ]);
      for (const [id, expected] of [
        [alice.id, OWN_SUBJECT_EXPECTED_NOW.alice],
        [bob.id, OWN_SUBJECT_EXPECTED_NOW.bob],
        [none.id, OWN_SUBJECT_EXPECTED_NOW.none],
      ] as const) {
        const reread = await store.get(ctx, id);
        expect(reread?.decayBaseSeq).toBe(expected);
        expect(reread?.decayFloorSeq).toBe(ownSubjectFloor(expected));
      }
    });

    it("recordUsageAndReinforce（任意メソッド、あれば）も、行ごとに自身の subject の S_x を足す（ADR 0394 / Issue #961）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq?.() !== true) {
        // 任意の宣言（ADR 0394）——宣言しない adapter には runtime が今までどおりの値を渡すので、この歯は成立しない（skip 相当）。
        return;
      }
      if (typeof store.recordUsageAndReinforce !== "function") {
        return;
      }
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, ctx);
      const alice = await memoryForOwnSubject(store, ctx, "alice", "own-subject-usage-a");
      const bob = await memoryForOwnSubject(store, ctx, "bob", "own-subject-usage-b");
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        query: { text: "fixture" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic" as const,
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" as const },
        explain: { stages: [] },
        returnedMemories: [],
      });
      const at = new Date(alice.recordedAt.getTime() + 1000 * 60 * 60);

      await store.recordUsageAndReinforce(ctx, recallId, [alice.id, bob.id], at, {
        nowSeq: OWN_SUBJECT_T,
        addOwnSubjectSeq: true,
      });

      expect((await store.get(ctx, alice.id))?.decayBaseSeq).toBe(OWN_SUBJECT_EXPECTED_NOW.alice);
      expect((await store.get(ctx, bob.id))?.decayBaseSeq).toBe(OWN_SUBJECT_EXPECTED_NOW.bob);
    });

    it("supportsAddOwnSubjectSeq を宣言する store は、真偽値を返す（宣言は任意。省略は「読めない」と同じ）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq === undefined) {
        return;
      }
      expect(typeof store.supportsAddOwnSubjectSeq()).toBe("boolean");
    });

    it("addOwnSubjectSeq を省略・false にすると、nowSeq をそのまま起点にする（S_x があっても足さない。この項目を足す以前と同じ）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, ctx);
      const omitted = await memoryForOwnSubject(store, ctx, "alice", "own-subject-omit-a");
      const explicitFalse = await memoryForOwnSubject(store, ctx, "bob", "own-subject-omit-b");
      const at = new Date(omitted.recordedAt.getTime() + 1000 * 60 * 60);

      const a = await store.reinforce(ctx, omitted.id, at, { nowSeq: OWN_SUBJECT_T });
      const b = await store.reinforce(ctx, explicitFalse.id, at, {
        nowSeq: OWN_SUBJECT_T,
        addOwnSubjectSeq: false,
      });

      expect(a.decayBaseSeq).toBe(OWN_SUBJECT_T);
      expect(a.decayFloorSeq).toBe(ownSubjectFloor(OWN_SUBJECT_T));
      expect(b.decayBaseSeq).toBe(OWN_SUBJECT_T);
    });

    it("addOwnSubjectSeq: true でも nowSeq が無ければ何もしない（活動時計側の3列は据え置く。S_x を『いま』として扱わない）", async () => {
      const store = await createStore();
      if (store.supportsAddOwnSubjectSeq?.() !== true) {
        // 任意の宣言（ADR 0394）——宣言しない adapter には runtime が今までどおりの値を渡すので、この歯は成立しない（skip 相当）。
        return;
      }
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedSubjectCounters(store, ctx);
      const memory = await memoryForOwnSubject(store, ctx, "alice", "own-subject-no-nowseq");
      const at = new Date(memory.recordedAt.getTime() + 1000 * 60 * 60);

      const reinforced = await store.reinforce(ctx, memory.id, at, { addOwnSubjectSeq: true });

      expect(reinforced.decayBaseSeq).toBe(0);
      expect(reinforced.decayFloorSeq).toBe(10);
      expect(reinforced.halfLifeRecalls).toBe(360);
    });

    // -------------------------------------------------------------------
    // updateStatus（docs/memory-model.md §5）
    // -------------------------------------------------------------------

    it("updateStatus は status を更新し、supersededById を任意で設定できる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const oldMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );
      const newMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1" }),
      );

      const updated = await store.updateStatus(ctx, oldMemory.id, "superseded", {
        supersededById: newMemory.id,
      });

      expect(updated.status).toBe("superseded");
      expect(updated.supersededById).toBe(newMemory.id);
    });

    it("updateStatus は opts を省略すると supersededById を変えない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      const updated = await store.updateStatus(ctx, memory.id, "archived");

      expect(updated.status).toBe("archived");
      expect(updated.supersededById ?? null).toBe(memory.supersededById ?? null);
    });

    it("updateStatus は存在しない Memory に対して失敗する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // UUID の形をした id を渡す必要がある（NONEXISTENT_MEMORY_ID 定義参照）。
      // メッセージまで固定するのは、ガード節が抜けて null 参照の TypeError に
      // すり替わっても緑のままになる事故を防ぐため（NOT_FOUND_ERROR_MESSAGE 定義参照）。
      await expect(store.updateStatus(ctx, NONEXISTENT_MEMORY_ID, "archived")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // mapping.ts の isUuidLike の doc コメントが定める基準に当たる（setEmbeddingStatus と
    // 同じ理由）: 形式不正な id も「対象が無い」と同じ例外に寄せる。
    it("updateStatus は形式不正な id に対しても『memory not found』と同じ例外を投げる（ドライバのエラーを漏らさない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.updateStatus(ctx, "does-not-exist", "archived")).rejects.toThrow(
        NOT_FOUND_ERROR_MESSAGE,
      );
    });

    // -------------------------------------------------------------------
    // updateStatus の expectedStatus（compare-and-swap、ADR 0030・安全弁3）
    // -------------------------------------------------------------------

    it("updateStatus は expectedStatus が現在の status と一致すれば更新する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      expect(memory.status).toBe("active");

      const updated = await store.updateStatus(ctx, memory.id, "superseded", {
        expectedStatus: "active",
        supersededById: winner.id,
      });

      expect(updated.status).toBe("superseded");
    });

    // ADR 0499 の対照: 弾くのは purge 済み（`purgedAt` が非 `null`）の行だけで、purge されていない forgotten の行は
    // `expectedStatus: 'forgotten'` に一致して更新できる（doc「書き込み時点で対象 Memory の `status` がその値と一致するときだけ更新する」）。
    it("updateStatus は purge されていない forgotten の行には expectedStatus: 'forgotten' で更新できる（ADR 0499 の対照）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "non-purged-forgotten-cas-update-status",
          status: "forgotten",
        }),
      );
      expect(memory.purgedAt ?? null).toBeNull();

      const updated = await store.updateStatus(ctx, memory.id, "active", {
        expectedStatus: "forgotten",
      });

      expect(updated.status).toBe("active");
      expect((await store.get(ctx, memory.id))?.status).toBe("active");
    });

    it("updateStatus は expectedStatus が現在の status と不一致なら MemoryStatusConflictError を投げ、行を一切変えない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived"); // 現在の status を archived にしておく

      await expectRejectsWithStoreError(
        store.updateStatus(ctx, memory.id, "superseded", {
          expectedStatus: "active",
          supersededById: winner.id,
        }),
        isMemoryStatusConflictError,
        "MemoryStatusConflictError",
      );

      // 読み直して、行が一切変わっていないことを確認する（黙って部分的に書かれていない）。
      const unchanged = await store.get(ctx, memory.id);
      expect(unchanged?.status).toBe("archived");
    });

    it("updateStatus は expectedStatus を渡しても、投げる MemoryStatusConflictError の observedStatus に現在の status が入る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived");

      let caught: unknown;
      await store
        .updateStatus(ctx, memory.id, "superseded", {
          expectedStatus: "active",
          supersededById: winner.id,
        })
        .catch((error: unknown) => {
          caught = error;
        });

      expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
      const conflict = caught as MemoryStatusConflictError;
      expect(conflict.memoryId).toBe(memory.id);
      expect(conflict.expectedStatus).toBe("active");
      expect(conflict.observedStatus).toBe("archived");
    });

    it("updateStatus は expectedStatus を省略すると、今日どおり status に関係なく更新する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived");

      // expectedStatus 無し——現在の status（archived）と違う値を期待していないので通る。
      const updated = await store.updateStatus(ctx, memory.id, "forgotten");
      expect(updated.status).toBe("forgotten");
    });

    it("updateStatus は存在しない id に expectedStatus を渡しても、競合ではなく『対象が無い』の例外になる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );

      // UUID の形をした id を渡す必要がある（NONEXISTENT_MEMORY_ID 定義参照）。
      // 「MemoryStatusConflictError ではない」を確かめるだけでは
      // 「競合ではない」までしか測れず、ガード節が抜けて null 参照の TypeError に
      // すり替わっても（TypeError も MemoryStatusConflictError ではないので）緑のまま
      // になる。ADR 0030 の主張どおり「競合ではなく『対象が無い』」であることまで
      // 押さえるため、メッセージも NOT_FOUND_ERROR_MESSAGE に固定する。
      const rejection = store.updateStatus(ctx, NONEXISTENT_MEMORY_ID, "superseded", {
        expectedStatus: "active",
        supersededById: winner.id,
      });
      await expectRejectsWithoutStoreError(
        rejection,
        isMemoryStatusConflictError,
        "MemoryStatusConflictError",
      );
      await expect(rejection).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);
    });

    // -------------------------------------------------------------------
    // updateStatusWithEvent（status 更新とイベント追記を同一トランザクションで、ADR 0031）
    //
    // 🔴 守る不変条件: memories.status の更新が永続化されたことと、対応するイベントが
    // 永続化されたことは、同値である。以下の各ケースで「Memory の状態」と「積まれた
    // イベントの数」を必ず並べて assert する——どちらか一方だけを見ると、この不変条件が
    // 崩れていても検査をすり抜けてしまう。
    // -------------------------------------------------------------------

    function buildSupersedeEvent(ctx: Ctx, memoryId: MemoryId, digest: string): NewMemoryEvent {
      return {
        tenantId: ctx.tenantId,
        memoryId,
        kind: "superseded",
        actor: { type: "system" },
        digestSnapshot: digest,
        sizeBeforeBytes: null,
        meta: { reason: "conformance-test" },
      };
    }

    it("updateStatusWithEvent は成功時、Memory を更新し、かつイベントを1件積む", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      expect(memory.status).toBe("active");

      const { memory: updated, event } = await store.updateStatusWithEvent(
        ctx,
        memory.id,
        "superseded",
        { expectedStatus: "active", supersededById: winner.id },
        buildSupersedeEvent(ctx, memory.id, memory.digest),
      );

      expect(updated.status).toBe("superseded");
      expect(event.kind).toBe("superseded");
      expect(event.memoryId).toBe(memory.id);

      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("superseded");
    });

    it("updateStatusWithEvent は CAS に弾かれたら MemoryStatusConflictError を投げ、Memory は一切変わらず、イベントも1件も積まれない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived"); // 現在の status を archived にしておく

      await expectRejectsWithStoreError(
        store.updateStatusWithEvent(
          ctx,
          memory.id,
          "superseded",
          { expectedStatus: "active", supersededById: winner.id },
          buildSupersedeEvent(ctx, memory.id, memory.digest),
        ),
        isMemoryStatusConflictError,
        "MemoryStatusConflictError",
      );

      // 行が一切変わっていない（黙って部分的に書かれていない）。
      const unchanged = await store.get(ctx, memory.id);
      expect(unchanged?.status).toBe("archived");

      // イベントも1件も積まれていない。
      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toEqual([]);
    });

    it("updateStatusWithEvent が CAS で投げる MemoryStatusConflictError の memoryId/expectedStatus/observedStatus は逐次の呼び出しに限った約束である（Issue #1412 コメント2）", async () => {
      // ⚠ ここで検査するのは、CAS が破れた「直後にもう一度読み直した値」が3欄に入る
      // ことであって、並行の下での正しさではない——`MemoryStatusConflictError` の
      // doc コメント（`observedStatus` は「弾かれた後に読み直した値」）どおり、
      // 弾かれた瞬間の値と一致する保証は無い。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived");

      let caught: unknown;
      await store
        .updateStatusWithEvent(
          ctx,
          memory.id,
          "superseded",
          { expectedStatus: "active", supersededById: winner.id },
          buildSupersedeEvent(ctx, memory.id, memory.digest),
        )
        .catch((error: unknown) => {
          caught = error;
        });

      expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
      const conflict = caught as MemoryStatusConflictError;
      expect(conflict.memoryId).toBe(memory.id);
      expect(conflict.expectedStatus).toBe("active");
      expect(conflict.observedStatus).toBe("archived");
    });

    it("updateStatusWithEvent は対象が無ければ『memory not found』の例外を投げ、イベントも積まれない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      // 別 PR が直した既存の "does-not-exist" 検査とは別に、well-formed だが実在しない
      // UUID を使う（`randomUUID()`）——`.rejects.toThrow()` を引数無しで使うと TypeError
      // でも通ってしまうため、メッセージまで固定する。
      const missingId = randomUUID();

      await expect(
        store.updateStatusWithEvent(
          ctx,
          missingId,
          "superseded",
          { supersededById: winner.id },
          buildSupersedeEvent(ctx, missingId, "digest"),
        ),
      ).rejects.toThrow(/memory not found for tenant/);

      const events = await listEventsForMemory(ctx, missingId);
      expect(events).toEqual([]);
    });

    // mapping.ts の isUuidLike の doc コメントが定める基準に当たる（他の族B口と
    // 同じ理由）: 形式不正な id も「対象が無い」と同じ例外に寄せる。
    // 🔴 例外が飛ぶだけでなく、イベントが1件も積まれていないことまで見る——
    // ガードをトランザクションの外に置いても中に置いても結果（イベント0件）は
    // 同じだが、`listEventsForMemory` を使わないと「例外は正しいメッセージだが
    // 実は先に1件書き込んでからロールバックし損ねている」ような事故を見逃す。
    it("updateStatusWithEvent は形式不正な id に対しても『memory not found』と同じ例外を投げ、イベントも積まれない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0503: superseded は置き換えた側（別の記憶）を伴う。この歯の関心事ではないので、勝者を1件用意して渡す。
      const winner = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "superseding-winner" }),
      );
      const malformedId = "does-not-exist";

      await expect(
        store.updateStatusWithEvent(
          ctx,
          malformedId,
          "superseded",
          { supersededById: winner.id },
          buildSupersedeEvent(ctx, malformedId, "digest"),
        ),
      ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

      const events = await listEventsForMemory(ctx, malformedId);
      expect(events).toEqual([]);
    });

    it("updateStatusWithEvent は expectedStatus を省略すると、今日の updateStatus どおり無条件に更新し、イベントも積む", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.updateStatus(ctx, memory.id, "archived");

      const { memory: updated } = await store.updateStatusWithEvent(
        ctx,
        memory.id,
        "forgotten",
        {},
        {
          tenantId: ctx.tenantId,
          memoryId: memory.id,
          kind: "forgotten",
          actor: { type: "human" },
          digestSnapshot: memory.digest,
          sizeBeforeBytes: null,
          meta: {},
        },
      );

      expect(updated.status).toBe("forgotten");
      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("forgotten");
    });

    // -------------------------------------------------------------------
    // supersedeWithNewMemories（news の作成と supersede を1トランザクションで、
    // Issue #134 / ADR 0100）。docs/memory-model.md §11 行5 が要求する「旧行の status 更新と
    // 新 Memory の作成は1トランザクションで完結させる」の、`updateStatusWithEvent`
    // （ADR 0031）が範囲外にしていた後半を埋める。🔴 任意メソッド——`supportsSupersede-
    // WithNewMemories` が false の adapter では、メソッドそのものが存在しないことだけを
    // 検査する。
    // -------------------------------------------------------------------

    if (supportsSupersedeWithNewMemories) {
      // ADR 0499 の対照: 弾くのは purge 済み（`purgedAt` が非 `null`）の行だけである。purge されていない forgotten の行は
      // `expectedStatus: 'forgotten'` に一致する（`updateStatus` の doc「書き込み時点で対象 Memory の `status` がその値と
      // 一致するときだけ更新する」。`supersede[].expectedStatus` も同じ）。forgotten 全般を弾く実装を捕まえる。
      it("supersedeWithNewMemories は purge されていない forgotten の対象には expectedStatus: 'forgotten' で置き換わる（ADR 0499 の対照）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "non-purged-forgotten-cas-supersede",
            status: "forgotten",
          }),
        );
        expect(memory.purgedAt ?? null).toBeNull();

        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "non-purged-forgotten-cas-supersede-news",
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: memory.id,
              supersededByIndex: 0,
              expectedStatus: "forgotten",
              event: buildSupersedeEvent(ctx, memory.id, memory.digest),
            },
          ],
        );

        expect(result.conflicted).toEqual([]);
        expect(result.superseded).toHaveLength(1);
        const after = await store.get(ctx, memory.id);
        expect({ status: after?.status, supersededById: after?.supersededById }).toEqual({
          status: "superseded",
          supersededById: result.created[0]!.memory.id,
        });
      });

      it("supersedeWithNewMemories は news を作り（3件）、created を news と同じ順序で返し、supersededByIndex が指す行へ寄せる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const oldA = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "old-a" }),
        );
        const oldB = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "old-b" }),
        );

        // 🔴 news は**3件**でなければならない（ADR 0100 の穴①）。`created[i]` が `news[i]` に
        // 対応していることは型が何も保証しておらず、並びがずれると `superseded_by_id` に
        // 別の記憶の id が書かれたまま検査が緑で通る。1件では順序という概念が無く、2件では
        // 「逆順にする」変異が「入れ替える」変異と区別できない——3件にして、かつ
        // **異なる索引（0 と 2）へ寄せる**ことで、並びの取り違えを一意に捕まえる。
        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                content: "news-1 の本文",
                contentHash: "news-1",
              }),
              jobKinds: ["embed"],
            },
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                content: "news-2 の本文",
                contentHash: "news-2",
              }),
              jobKinds: [],
            },
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                content: "news-3 の本文",
                contentHash: "news-3",
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: oldA.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, oldA.id, oldA.digest),
            },
            {
              id: oldB.id,
              supersededByIndex: 2,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, oldB.id, oldB.digest),
            },
          ],
        );

        // 🔴 穴①: `created` は `news` と同じ順序・同じ長さで返る。
        expect(result.created).toHaveLength(3);
        expect(result.created.map((c) => c.memory.contentHash)).toEqual([
          "news-1",
          "news-2",
          "news-3",
        ]);
        expect(result.created.map((c) => c.memory.content)).toEqual([
          "news-1 の本文",
          "news-2 の本文",
          "news-3 の本文",
        ]);
        expect(result.created.every((c) => c.created)).toBe(true);
        expect(result.created[0]?.jobs).toHaveLength(1);
        expect(result.created[1]?.jobs).toHaveLength(0);
        expect(result.created[2]?.jobs).toHaveLength(0);

        // 索引 0 と 2 が別の行を指していること自体を固定する——さもないと下の2つの
        // assertion が「同じ id を2回見ている」だけになり、並びの取り違えを見逃す。
        const anchor0 = result.created[0]!.memory.id;
        const anchor2 = result.created[2]!.memory.id;
        expect(anchor0).not.toBe(anchor2);

        expect(result.conflicted).toEqual([]);
        expect(result.superseded).toHaveLength(2);

        const updatedA = await store.get(ctx, oldA.id);
        const updatedB = await store.get(ctx, oldB.id);
        expect(updatedA?.status).toBe("superseded");
        expect(updatedA?.supersededById).toBe(anchor0);
        expect(updatedB?.status).toBe("superseded");
        expect(updatedB?.supersededById).toBe(anchor2);

        expect(await listEventsForMemory(ctx, oldA.id)).toHaveLength(1);
        expect(await listEventsForMemory(ctx, oldB.id)).toHaveLength(1);
      });

      it("supersedeWithNewMemories は CAS に弾かれた対象を conflicted に積み、他の news/supersede は commit される", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const oldOk = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "old-ok" }),
        );
        const oldConflicted = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "old-conflicted" }),
        );
        await store.updateStatus(ctx, oldConflicted.id, "archived");
        // ⚠ ここは**リテラルで書く**。`oldConflicted.status` を読んで期待値にしてはいけない
        // ——in-memory は Map の行の参照をそのまま返すので `updateStatus` の後に読むと
        // `"archived"` に見えるが、postgres は切り離された行を返すので `"active"` のまま
        // であり、**同じ式が adapter ごとに別の期待値になる**（CI の postgres ジョブで
        // 実際に落ちた: `expected 'archived' to be 'active'`）。
        // 「CAS に弾かれた対象は一切変わっていない」の正しい期待値は、直前に自分で書いた
        // `"archived"` そのものである。
        const observedBeforeStatus = "archived";

        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "news-conflict" }),
              jobKinds: [],
            },
          ],
          [
            {
              id: oldOk.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, oldOk.id, oldOk.digest),
            },
            {
              id: oldConflicted.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, oldConflicted.id, oldConflicted.digest),
            },
          ],
        );

        // CAS に弾かれた対象は conflicted に積まれる——例外にはならない。
        expect(result.conflicted).toEqual([{ id: oldConflicted.id, observedStatus: "archived" }]);
        // 他の news・supersede は commit される。
        expect(result.created).toHaveLength(1);
        expect(result.created[0]?.created).toBe(true);
        expect(result.superseded).toHaveLength(1);

        const updatedOk = await store.get(ctx, oldOk.id);
        expect(updatedOk?.status).toBe("superseded");
        expect(updatedOk?.supersededById).toBe(result.created[0]!.memory.id);

        // 弾かれた対象は一切変わっていない（プリミティブに写し取った値と比較する）。
        const stillConflicted = await store.get(ctx, oldConflicted.id);
        expect(stillConflicted?.status).toBe(observedBeforeStatus);
        expect(await listEventsForMemory(ctx, oldConflicted.id)).toEqual([]);
      });

      /**
       * Issue #1237: `opts.now` を渡すと、news に積む outbox 行の `availableAt`・`createdAt` に
       * その値を使う。壁時計のままだと、壁時計より過去の時計を注入した runtime の `tick` が、
       * 訂正・統合で生まれた Memory の embed ジョブを取れない。
       */
      it("supersedeWithNewMemories は opts.now を渡すと、news の outbox 行の availableAt・createdAt にその値を使う", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2020-01-01T00:00:00.000Z");
        const old = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "supersede-opts-now-old" }),
        );
        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "supersede-opts-now-new",
              }),
              jobKinds: ["embed"],
            },
          ],
          [
            {
              id: old.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, old.id, old.digest),
            },
          ],
          { now },
        );
        const job = result.created[0]?.jobs[0];
        expect({ availableAt: job?.availableAt, createdAt: job?.createdAt }).toEqual({
          availableAt: now,
          createdAt: now,
        });
      });

      /** ⭐ 非破壊の確認: `opts` を省略すると、今日どおり壁時計になる。 */
      it("supersedeWithNewMemories は opts を省略すると、news の outbox 行の availableAt・createdAt は壁時計になる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const startedAt = Date.now();
        const old = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "supersede-wall-old" }),
        );
        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "supersede-wall-new",
              }),
              jobKinds: ["embed"],
            },
          ],
          [
            {
              id: old.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, old.id, old.digest),
            },
          ],
        );
        const job = result.created[0]!.jobs[0]!;
        for (const at of [job.availableAt, job.createdAt]) {
          expect(at.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
          expect(at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
        }
      });

      it("supersedeWithNewMemories は supersede 対象がそもそも存在しなければ throw し、news の作成も含めてロールバックする", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const missingId = randomUUID();
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const newsInput = buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "conformance-supersede-with-new-memories-v1",
          contentHash: "rollback-check-not-found",
        });

        await expect(
          store.supersedeWithNewMemories!(
            ctx,
            [{ input: newsInput, jobKinds: [] }],
            [
              {
                id: missingId,
                supersededByIndex: 0,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, missingId, "digest"),
              },
            ],
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        // news が本当にロールバックされたことの確認: 同じ冪等キーでもう一度
        // createMemoryWithOutbox を呼ぶと、ロールバックされていれば新規作成
        // （created: true）になる。ロールバックされていなければ既存行に衝突して
        // created: false になる。
        const { created } = await store.createMemoryWithOutbox(ctx, newsInput, []);
        expect(created).toBe(true);
      });

      // Issue #759 組B: `supersede[].id` に**他テナントの** Memory を渡した場合、対象が
      // そもそも無いのと同じ扱い（「memory not found」）になるべきである——`updateStatus`/
      // `updateStatusWithEvent` と同じ契約（このファイル冒頭の「クロステナントの
      // updateStatus/reinforce は…」参照）。この歯は今回追加するまで無かった。手作業の
      // 変異試験で、supersede ループの UPDATE 文から `tenant_id = ...` を落としても、
      // 既存の supersedeWithNewMemories 系テストは全て緑のままだった（実測）——
      // 他テナントの行を書き換えてしまう変異が構造的に見逃されていた。
      it("supersedeWithNewMemories は supersede 対象が他テナントの Memory だと throw し、news の作成も含めてロールバックし、対象は無傷のまま", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const oldA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "cross-tenant-old-a" }),
        );
        const observation = await store.createObservation(
          ctxB,
          buildNewObservationFixture({ tenantId: "tenant-b" }),
        );
        const newsInput = buildNewMemoryFixture({
          tenantId: "tenant-b",
          sourceObservationId: observation.id,
          extractorVersion: "conformance-supersede-with-new-memories-v1",
          contentHash: "cross-tenant-rollback-check",
        });

        // ctxB から ctxA の Memory を supersede しようとする——対象が無いのと同じ扱いに
        // なるべきで、expectedStatus は付けない（「対象が無い」と「CAS 競合」を混同しない
        // ため。上の「対象がそもそも存在しなければ throw」テストと同じ形）。
        await expect(
          store.supersedeWithNewMemories!(
            ctxB,
            [{ input: newsInput, jobKinds: [] }],
            [
              {
                id: oldA.id,
                supersededByIndex: 0,
                event: buildSupersedeEvent(ctxB, oldA.id, "digest"),
              },
            ],
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        // tenant-a 側の対象は無傷のまま。
        const unchanged = await store.get(ctxA, oldA.id);
        expect(unchanged?.status).toBe("active");
        expect(unchanged?.supersededById ?? null).toBeNull();
        expect(await listEventsForMemory(ctxA, oldA.id)).toEqual([]);

        // news もロールバックされている（上のテストと同じ確認方法）。
        const { created } = await store.createMemoryWithOutbox(ctxB, newsInput, []);
        expect(created).toBe(true);
      });

      it("supersedeWithNewMemories は範囲外の supersededByIndex を RangeError で落とし、news の作成もロールバックする", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const oldA = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "old-a-range" }),
        );
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const newsInput = buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          extractorVersion: "conformance-supersede-with-new-memories-v1",
          contentHash: "rollback-check-out-of-range",
        });

        // 🔴 穴②: 「呼び手が壊れた索引を渡した」は、「CAS で弾かれた」とも「対象の行が
        // 無い」とも別の失敗である。⛔ 潰さない——`RangeError` であること・メッセージまで
        // 固定して、`conflicted` に紛れ込む実装や「memory not found」に化ける実装を落とす。
        await expect(
          store.supersedeWithNewMemories!(
            ctx,
            [{ input: newsInput, jobKinds: [] }],
            [
              {
                id: oldA.id,
                supersededByIndex: 1,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, oldA.id, oldA.digest),
              },
            ],
          ),
        ).rejects.toThrow(/supersededByIndex out of range/);

        // 対象は一切変わっていない。
        const unchanged = await store.get(ctx, oldA.id);
        expect(unchanged?.status).toBe("active");
        expect(await listEventsForMemory(ctx, oldA.id)).toEqual([]);

        // news の作成もロールバックされている（同じ冪等キーで created: true になる）。
        const { created } = await store.createMemoryWithOutbox(ctx, newsInput, []);
        expect(created).toBe(true);
      });

      // ADR 0303（Issue #567）決定1: `superseded` である間、`decay_floor_at` を読む者は
      // 居ない（段1の部分索引にも段5の集計にも載らない）。⟹ superseded 化そのものは
      // この列を動かさない——凍結する。戻す側（`restoreSuperseded`）が reinforce で
      // 引き直すまで、書き込み時点の値のまま止まることを固定する。
      it("supersedeWithNewMemories は旧行を superseded にしても decayFloorAt を動かさない（凍結。ADR 0303）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const decayFloorAt = new Date("2026-03-01T00:00:00.000Z");
        const old = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "freeze-old", decayFloorAt }),
        );

        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "freeze-new" }),
              jobKinds: [],
            },
          ],
          [
            {
              id: old.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, old.id, old.digest),
            },
          ],
        );

        expect(result.superseded).toHaveLength(1);
        const after = await store.get(ctx, old.id);
        expect(after?.status).toBe("superseded");
        expect(after?.decayFloorAt.getTime()).toBe(decayFloorAt.getTime());
      });

      // Issue #1238 A1（#1231 の棚卸しが挙げた候補）: news を作る途中（2件目）で
      // 投げたら、1件目の Memory・outbox・ラベルも残さない。上の「対象がそもそも
      // 存在しなければ throw」系の歯は supersede 側の事前検証の失敗だけを見ており、
      // news 自体の作成途中の失敗（2件目が外部キー相当の検査で落ちる）は検査していなかった
      // （`packages/testkit/src/__tests__/in-memory-fixtures-no-partial-write.test.ts` が
      // fixture 単体では既に固定していたが、conformance suite には無かった）。
      it("supersedeWithNewMemories は news[1] の sourceObservationId が実在しないと投げ、news[0]・outbox・ラベルも旧行も一切残さない（1トランザクション）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const old = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "no-partial-write-old" }),
        );
        // news[0] の行そのものが残っていないかを、冪等キーの索引を経由せず直接見るための
        // 足場（`listBySourceObservation` は必須メソッド）。⚠ `createMemoryWithOutbox` の
        // 再送だけで確認すると、冪等キーの索引だけがロールバックされて Memory 行そのものは
        // 孤児のまま残る変異（実際に手作業で撃って確認した）を見逃す——索引が空なら
        // 再送は「新規作成」として素通りしてしまうため。
        const newsObservation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const newsExtractorVersion = "no-partial-write-extractor-v1";
        const labelsBefore = supportsLabels ? await store.listLabels!(ctx) : null;

        await expect(
          store.supersedeWithNewMemories!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  content: "news 1",
                  contentHash: "no-partial-write-news-1",
                  tags: ["no-partial-write-tag"],
                  sourceObservationId: newsObservation.id,
                  extractorVersion: newsExtractorVersion,
                }),
                jobKinds: ["embed"],
              },
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  content: "news 2",
                  contentHash: "no-partial-write-news-2",
                  sourceObservationId: randomUUID(),
                }),
                jobKinds: ["embed"],
              },
            ],
            [
              {
                id: old.id,
                supersededByIndex: 0,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, old.id, old.digest),
              },
            ],
          ),
        ).rejects.toThrow();

        // 旧行（supersede 対象）は無傷のまま。
        const unchanged = await store.get(ctx, old.id);
        expect(unchanged?.status).toBe("active");
        expect(await listEventsForMemory(ctx, old.id)).toEqual([]);

        // news[0] の行そのものが残っていない（孤児にならない）。
        expect(
          await store.listBySourceObservation(ctx, newsObservation.id, newsExtractorVersion),
        ).toEqual([]);

        // ラベルも増えていない（news[0] の tags から作られるはずだったラベルが残らない）。
        if (supportsLabels) {
          expect(await store.listLabels!(ctx)).toEqual(labelsBefore);
        }

        // news[0] がロールバックされていたことの確認: 同じ冪等キーでもう一度作ると
        // created: true になる（ロールバックされていなければ既存行に衝突して false）。
        const retry = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            content: "news 1",
            contentHash: "no-partial-write-news-1",
            tags: ["no-partial-write-tag"],
            sourceObservationId: newsObservation.id,
            extractorVersion: newsExtractorVersion,
          }),
          [],
        );
        expect(retry.created).toBe(true);
      });

      it("supersedeWithNewMemories が返した created[].memory を呼び手が書き換えても、次の get は影響を受けない（Issue #1412 A8）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const old = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "a8-supersede-return-old" }),
        );

        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                content: "news 1",
                contentHash: "a8-supersede-return-news",
                tags: ["original-tag"],
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: old.id,
              supersededByIndex: 0,
              event: buildSupersedeEvent(ctx, old.id, old.digest),
            },
          ],
        );

        expect(result.created).toHaveLength(1);
        const created = result.created[0]!.memory;
        created.tags.push("mutated-by-caller");

        const reread = await store.get(ctx, created.id);
        expect(reread?.tags).toEqual(["original-tag"]);
      });
    } else {
      it("supersedeWithNewMemories は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.supersedeWithNewMemories).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // opts.abortIfForgotten（Issue #1226、ADR 0375 決定7）。`createMemoryWithOutbox`/
    // `supersedeWithNewMemories?` という既存の任意メソッドに足した新しいパラメータ——
    // `supportsAbortIfForgotten` は3状態の任意フラグ（`supportsOnlyMemoryIdsFilter`/
    // `supportsLabels` と同じ形、doc コメント参照）。
    // -------------------------------------------------------------------

    if (supportsAbortIfForgotten === true) {
      it("createMemoryWithOutbox は abortIfForgotten に forgotten な id を含むと SourceMemoryForgottenError を投げ、何も書かない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const forgottenSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-if-forgotten-source" }),
        );
        await store.updateStatus(ctx, forgottenSource.id, "forgotten");

        await expect(
          store.createMemoryWithOutbox(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-if-forgotten-new",
            }),
            ["embed"],
            { abortIfForgotten: [forgottenSource.id] },
          ),
        ).rejects.toMatchObject({
          name: "SourceMemoryForgottenError",
          method: "createMemoryWithOutbox",
          forgottenIds: [forgottenSource.id],
        });
      });

      it("createMemoryWithOutbox は abortIfForgotten の id が forgotten でなければ今日どおり書く", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const activeSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-if-forgotten-active" }),
        );

        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-forgotten-new-2",
          }),
          ["embed"],
          { abortIfForgotten: [activeSource.id] },
        );
        expect(result.created).toBe(true);
      });

      it("createMemoryWithOutbox は abortIfForgotten を省略すると見直しを一切行わない（今日どおり）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const forgottenSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-if-forgotten-omit" }),
        );
        await store.updateStatus(ctx, forgottenSource.id, "forgotten");

        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-forgotten-omit-new",
          }),
          ["embed"],
        );
        expect(result.created).toBe(true);
      });

      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories は opts.abortIfForgotten に forgotten な id を含むと SourceMemoryForgottenError を投げ、news も supersede も一切書かない", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const forgottenSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-if-forgotten-supersede-a",
            }),
          );
          await store.updateStatus(ctx, forgottenSource.id, "forgotten");
          const otherSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-if-forgotten-supersede-b",
            }),
          );

          await expect(
            store.supersedeWithNewMemories!(
              ctx,
              [
                {
                  input: buildNewMemoryFixture({
                    tenantId: "tenant-1",
                    contentHash: "abort-if-forgotten-supersede-news",
                  }),
                  jobKinds: [],
                },
              ],
              [
                {
                  id: forgottenSource.id,
                  supersededByIndex: 0,
                  expectedStatus: "active",
                  event: buildSupersedeEvent(ctx, forgottenSource.id, forgottenSource.digest),
                },
                {
                  id: otherSource.id,
                  supersededByIndex: 0,
                  expectedStatus: "active",
                  event: buildSupersedeEvent(ctx, otherSource.id, otherSource.digest),
                },
              ],
              { abortIfForgotten: [forgottenSource.id, otherSource.id] },
            ),
          ).rejects.toMatchObject({
            name: "SourceMemoryForgottenError",
            method: "supersedeWithNewMemories",
            forgottenIds: [forgottenSource.id],
          });

          // otherSource は superseded へ動いていない——news も一切書かれていない証拠。
          const stillOther = await store.get(ctx, otherSource.id);
          expect(stillOther?.status).toBe("active");
          expect(stillOther?.supersededById).toBeNull();
        });
      }

      if (supportsCreateMemoriesWithOutboxAndEvents === true) {
        // ADR 0416: `createMemoriesWithOutboxAndEvents` の `opts.abortIfForgotten`（`reflect` がこの口を使う）。
        const batchCreatedEvent = (ctx: Ctx, memory: Memory): NewMemoryEvent => ({
          tenantId: ctx.tenantId,
          memoryId: memory.id,
          kind: "created",
          at: new Date("2026-01-02T00:00:00.000Z"),
          actor: { type: "system" },
          digestSnapshot: memory.digest,
          sizeBeforeBytes: null,
          meta: { reason: "reflected" },
        });

        it("createMemoriesWithOutboxAndEvents は abortIfForgotten に forgotten な id を含むと SourceMemoryForgottenError を投げ、何も書かない（Memory も outbox も created も残らない）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const forgottenSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-batch-source" }),
          );
          await store.updateStatus(ctx, forgottenSource.id, "forgotten");
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: "tenant-1" }),
          );
          const news = ["abort-batch-a", "abort-batch-b"].map((contentHash) => ({
            input: buildNewMemoryFixture({
              tenantId: "tenant-1",
              sourceObservationId: observation.id,
              extractorVersion: "v1",
              contentHash,
            }),
            jobKinds: ["embed" as const],
          }));

          await expect(
            store.createMemoriesWithOutboxAndEvents!(
              ctx,
              news,
              (memory) => batchCreatedEvent(ctx, memory),
              { abortIfForgotten: [forgottenSource.id] },
            ),
          ).rejects.toMatchObject({
            name: "SourceMemoryForgottenError",
            method: "createMemoriesWithOutboxAndEvents",
            forgottenIds: [forgottenSource.id],
          });

          // 🔴 候補ごとの巻き戻し（`dropped`）に化けていない——例外はそのまま投げられ、何も書かれていない。
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
          expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);
        });

        it("createMemoriesWithOutboxAndEvents は abortIfForgotten の id が forgotten でなければ今日どおり書き（created も積む）、空配列・省略なら見直しを行わない", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const activeSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-batch-active" }),
          );
          const forgottenSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "abort-batch-forgotten" }),
          );
          await store.updateStatus(ctx, forgottenSource.id, "forgotten");
          const one = (contentHash: string) => [
            {
              input: buildNewMemoryFixture({ tenantId: "tenant-1", contentHash }),
              jobKinds: ["embed" as const],
            },
          ];

          const withActive = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            one("abort-batch-new-1"),
            (memory) => batchCreatedEvent(ctx, memory),
            { abortIfForgotten: [activeSource.id] },
          );
          expect(withActive.written.map((w) => w.created)).toEqual([true]);
          const createdEvents = (
            await listEventsForMemory(ctx, withActive.written[0]!.memory.id)
          ).filter((e) => e.kind === "created");
          expect(createdEvents).toHaveLength(1);

          const withEmpty = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            one("abort-batch-new-2"),
            (memory) => batchCreatedEvent(ctx, memory),
            { abortIfForgotten: [] },
          );
          expect(withEmpty.written.map((w) => w.created)).toEqual([true]);

          // 省略: forgotten な記憶が在っても見直さない（abortIfForgotten を渡していない）。
          const withOmitted = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            one("abort-batch-new-3"),
            (memory) => batchCreatedEvent(ctx, memory),
          );
          expect(withOmitted.written.map((w) => w.created)).toEqual([true]);
        });
      }
    } else if (supportsAbortIfForgotten === false) {
      it("createMemoryWithOutbox は abortIfForgotten を渡しても無視し、forgotten な id があっても今日どおり書く", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const forgottenSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-forgotten-ignored",
          }),
        );
        await store.updateStatus(ctx, forgottenSource.id, "forgotten");

        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-forgotten-ignored-new",
          }),
          ["embed"],
          { abortIfForgotten: [forgottenSource.id] },
        );
        expect(result.created).toBe(true);
      });

      if (supportsCreateMemoriesWithOutboxAndEvents === true) {
        it("createMemoriesWithOutboxAndEvents は abortIfForgotten を渡しても無視し、forgotten な id があっても今日どおり書く（ADR 0416）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const forgottenSource = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-batch-ignored",
            }),
          );
          await store.updateStatus(ctx, forgottenSource.id, "forgotten");

          const result = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "abort-batch-ignored-new",
                }),
                jobKinds: ["embed"],
              },
            ],
            (memory) => ({
              tenantId: ctx.tenantId,
              memoryId: memory.id,
              kind: "created",
              at: new Date("2026-01-02T00:00:00.000Z"),
              actor: { type: "system" },
              digestSnapshot: memory.digest,
              sizeBeforeBytes: null,
              meta: { reason: "reflected" },
            }),
            { abortIfForgotten: [forgottenSource.id] },
          );
          expect(result.written.map((w) => w.created)).toEqual([true]);
        });
      }
    } else {
      // `supportsAbortIfForgotten` を省略した adapter。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter`/`supportsLabels` の同じ分岐を参照。
      it(`⚠ 未検査: supportsAbortIfForgotten が指定されていない — adapter "${name}" に対して opts.abortIfForgotten の歯は検査していない`, () => {
        expect(supportsAbortIfForgotten).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // opts.abortIfSuperseded / opts.abortIfAllConflicted（ADR 0420。歯は ADR 0546 で suite に足した）。
    // `supportsAbortIfForgotten` と同じ3状態の任意フラグ（doc コメント参照）。
    // 本文は ADR 0458 の A2・A3 の歯（`packages/testkit/src/__tests__/memory-store-round31-teeth.ts`）を、
    // suite の公開の口だけで書き直したもの。
    // -------------------------------------------------------------------

    /** active な anchor に置き換えられた、`superseded` な記憶（abortIfSuperseded が見つけるべき id）。 */
    const createSupersededSource = async (store: MemoryStore, ctx: Ctx, tag: string) => {
      const anchor = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: `${tag}-anchor` }),
      );
      return store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: ctx.tenantId,
          contentHash: `${tag}-superseded`,
          status: "superseded",
          supersededById: anchor.id,
        }),
      );
    };
    /**
     * `abortIfSuperseded` が**断ってはいけない** id の見本（ADR 0546 追記）。active・archived・forgotten
     * （superseded 以外の status）と、**他テナントの** superseded。断ってよいのは「`ctx` のテナントの、
     * superseded な行」だけである。
     */
    const createNotAbortingSources = async (store: MemoryStore, ctx: Ctx, tag: string) => {
      const otherCtx: Ctx = { tenantId: "tenant-2" };
      const active = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: `${tag}-active` }),
      );
      const archived = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: ctx.tenantId,
          contentHash: `${tag}-archived`,
          status: "archived",
        }),
      );
      const forgotten = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: ctx.tenantId,
          contentHash: `${tag}-forgotten`,
          status: "forgotten",
        }),
      );
      const otherTenantSuperseded = await createSupersededSource(
        store,
        otherCtx,
        `${tag}-other-tenant`,
      );
      return { active, archived, forgotten, otherTenantSuperseded };
    };
    /** 同じテナントの superseded な記憶を2件（`changed` に全件載ることを見る歯が使う）。 */
    const createTwoSupersededSources = async (store: MemoryStore, ctx: Ctx, tag: string) => {
      const first = await createSupersededSource(store, ctx, `${tag}-1`);
      const second = await createSupersededSource(store, ctx, `${tag}-2`);
      return [first, second] as const;
    };
    const sortedChanged = (error: unknown) =>
      (error as { changed: Array<{ id: string; observedStatus: string }> }).changed
        .map((c) => [c.id, c.observedStatus] as const)
        .sort((a, b) => a[0].localeCompare(b[0]));
    const abortBatchCreatedEvent = (ctx: Ctx, memory: Memory): NewMemoryEvent => ({
      tenantId: ctx.tenantId,
      memoryId: memory.id,
      kind: "created",
      at: new Date("2026-01-02T00:00:00.000Z"),
      actor: { type: "system" },
      digestSnapshot: memory.digest,
      sizeBeforeBytes: null,
      meta: { reason: "reflected" },
    });

    if (supportsAbortIfSuperseded === true) {
      it("createMemoryWithOutbox は abortIfSuperseded に superseded な id を含むと SourceMemoryStatusChangedError（method・changed）を投げ、何も書かない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const supersededSource = await createSupersededSource(
          store,
          ctx,
          "abort-if-superseded-cmwo",
        );
        const activeSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-active",
          }),
        );
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const input = buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "abort-if-superseded-new",
          sourceObservationId: observation.id,
          extractorVersion: "v1",
        });

        await expect(
          store.createMemoryWithOutbox(ctx, input, ["embed"], {
            abortIfSuperseded: [activeSource.id, supersededSource.id],
          }),
        ).rejects.toMatchObject({
          name: "SourceMemoryStatusChangedError",
          method: "createMemoryWithOutbox",
          // active な id は changed に載らない（superseded だったものだけ）。
          changed: [{ id: supersededSource.id, observedStatus: "superseded" }],
        });

        // 何も書かれていない: Memory も outbox のジョブも残らない。
        expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
        expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);
      });

      it("createMemoryWithOutbox は abortIfSuperseded の id がすべて active なら今日どおり書き、空配列・省略なら見直しを行わない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const supersededSource = await createSupersededSource(store, ctx, "abort-if-superseded-ok");
        const activeSource = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-ok-active",
          }),
        );
        const fixture = (contentHash: string) =>
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash });

        const withActive = await store.createMemoryWithOutbox(
          ctx,
          fixture("abort-if-superseded-ok-1"),
          ["embed"],
          { abortIfSuperseded: [activeSource.id] },
        );
        expect(withActive.created).toBe(true);

        // 空配列・省略: superseded な記憶が在っても見直さない（渡していない）。
        const withEmpty = await store.createMemoryWithOutbox(
          ctx,
          fixture("abort-if-superseded-ok-2"),
          ["embed"],
          { abortIfSuperseded: [] },
        );
        expect(withEmpty.created).toBe(true);
        const omitted = await store.createMemoryWithOutbox(
          ctx,
          fixture("abort-if-superseded-ok-3"),
          ["embed"],
        );
        expect(omitted.created).toBe(true);
        // superseded な id を渡さなければ、superseded な記憶が世の中に在っても影響しない。
        expect((await store.get(ctx, supersededSource.id))?.status).toBe("superseded");
      });

      it("createMemoryWithOutbox は abortIfSuperseded に archived・forgotten な id が在っても断らず、今日どおり書く（断るのは superseded だけ）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { archived, forgotten } = await createNotAbortingSources(
          store,
          ctx,
          "abort-if-superseded-not-forgotten",
        );

        // forgotten は `abortIfForgotten` の領分であり、`abortIfSuperseded` は断らない。
        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-not-forgotten-new",
          }),
          ["embed"],
          { abortIfSuperseded: [archived.id, forgotten.id] },
        );
        expect(result.created).toBe(true);
        expect(result.jobs).toHaveLength(1);
      });

      it("createMemoryWithOutbox は abortIfSuperseded に他テナントの superseded な id が在っても見ず、今日どおり書く", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { active, otherTenantSuperseded } = await createNotAbortingSources(
          store,
          ctx,
          "abort-if-superseded-other-tenant",
        );

        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-other-tenant-new",
          }),
          ["embed"],
          { abortIfSuperseded: [active.id, otherTenantSuperseded.id] },
        );
        expect(result.created).toBe(true);
        // 他テナントの記憶は動いていない。
        expect((await store.get({ tenantId: "tenant-2" }, otherTenantSuperseded.id))?.status).toBe(
          "superseded",
        );
      });

      it("createMemoryWithOutbox は abortIfSuperseded に superseded な id が複数在れば、changed にその全件を載せる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const [first, second] = await createTwoSupersededSources(
          store,
          ctx,
          "abort-if-superseded-changed-all",
        );
        const active = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-changed-all-active",
          }),
        );

        const rejection = store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-changed-all-new",
          }),
          ["embed"],
          { abortIfSuperseded: [first.id, active.id, second.id] },
        );
        await expect(rejection).rejects.toMatchObject({
          name: "SourceMemoryStatusChangedError",
        });
        expect(sortedChanged(await rejection.catch((e: unknown) => e))).toEqual(
          [
            [first.id, "superseded"],
            [second.id, "superseded"],
          ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
        );
      });

      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories は abortIfSuperseded に superseded な id を含むと SourceMemoryStatusChangedError を投げ、news も supersede も一切書かない", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const supersededSource = await createSupersededSource(
            store,
            ctx,
            "abort-if-superseded-sup",
          );
          const target = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-if-superseded-target",
            }),
          );
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: "tenant-1" }),
          );
          const news = [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "abort-if-superseded-sup-new",
                sourceObservationId: observation.id,
                extractorVersion: "v1",
              }),
              jobKinds: [] as string[],
            },
          ];
          const supersede = [
            {
              id: target.id,
              supersededByIndex: 0,
              expectedStatus: "active" as const,
              event: buildSupersedeEvent(ctx, target.id, target.digest),
            },
          ];

          await expect(
            store.supersedeWithNewMemories!(ctx, news, supersede, {
              abortIfSuperseded: [supersededSource.id],
            }),
          ).rejects.toMatchObject({
            name: "SourceMemoryStatusChangedError",
            method: "supersedeWithNewMemories",
            changed: [{ id: supersededSource.id, observedStatus: "superseded" }],
          });

          // 見直しは書き込みの前: target は superseded へ動いておらず、news も無い。
          const stillTarget = await store.get(ctx, target.id);
          expect(stillTarget?.status).toBe("active");
          expect(stillTarget?.supersededById).toBeNull();
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);

          // 空配列なら見直さず、今日どおり書く。
          const ok = await store.supersedeWithNewMemories!(ctx, news, supersede, {
            abortIfSuperseded: [],
          });
          expect(ok.created[0]?.created).toBe(true);
          expect((await store.get(ctx, target.id))?.status).toBe("superseded");
        });

        /** `abortIfSuperseded` の歯（supersedeWithNewMemories の口）が使う、target 1件を superseded にする news・supersede の組。 */
        const supersedeCase = async (store: MemoryStore, ctx: Ctx, tag: string) => {
          const target = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: `${tag}-target` }),
          );
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId }),
          );
          const news = [
            {
              input: buildNewMemoryFixture({
                tenantId: ctx.tenantId,
                contentHash: `${tag}-new`,
                sourceObservationId: observation.id,
                extractorVersion: "v1",
              }),
              jobKinds: [] as string[],
            },
          ];
          const supersede = [
            {
              id: target.id,
              supersededByIndex: 0,
              expectedStatus: "active" as const,
              event: buildSupersedeEvent(ctx, target.id, target.digest),
            },
          ];
          return { target, observation, news, supersede };
        };

        it("supersedeWithNewMemories は abortIfSuperseded の id が active・archived・forgotten・他テナントの superseded だけなら断らず、今日どおり書く", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { active, archived, forgotten, otherTenantSuperseded } =
            await createNotAbortingSources(store, ctx, "abort-if-superseded-sup-ok");
          const { target, observation, news, supersede } = await supersedeCase(
            store,
            ctx,
            "abort-if-superseded-sup-ok",
          );

          const result = await store.supersedeWithNewMemories!(ctx, news, supersede, {
            abortIfSuperseded: [active.id, archived.id, forgotten.id, otherTenantSuperseded.id],
          });

          expect(result.created[0]?.created).toBe(true);
          expect(result.conflicted).toEqual([]);
          expect((await store.get(ctx, target.id))?.status).toBe("superseded");
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(1);
        });

        it("supersedeWithNewMemories は abortIfSuperseded に superseded な id が複数在れば、changed にその全件を載せる", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const [first, second] = await createTwoSupersededSources(
            store,
            ctx,
            "abort-if-superseded-sup-all",
          );
          const { target, news, supersede } = await supersedeCase(
            store,
            ctx,
            "abort-if-superseded-sup-all",
          );

          const rejection = store.supersedeWithNewMemories!(ctx, news, supersede, {
            abortIfSuperseded: [first.id, target.id, second.id],
          });
          await expect(rejection).rejects.toMatchObject({
            name: "SourceMemoryStatusChangedError",
            method: "supersedeWithNewMemories",
          });
          expect(sortedChanged(await rejection.catch((e: unknown) => e))).toEqual(
            [
              [first.id, "superseded"],
              [second.id, "superseded"],
            ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
          );
        });
      }

      if (supportsCreateMemoriesWithOutboxAndEvents === true) {
        it("createMemoriesWithOutboxAndEvents は abortIfSuperseded の id が active・archived・forgotten・他テナントの superseded だけなら断らず、今日どおり書く（created も積む）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { active, archived, forgotten, otherTenantSuperseded } =
            await createNotAbortingSources(store, ctx, "abort-if-superseded-batch-ok");
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: "tenant-1" }),
          );
          const news = ["abort-if-superseded-batch-ok-a", "abort-if-superseded-batch-ok-b"].map(
            (contentHash) => ({
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                sourceObservationId: observation.id,
                extractorVersion: "v1",
                contentHash,
              }),
              jobKinds: ["embed" as const],
            }),
          );

          const result = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            news,
            (memory) => abortBatchCreatedEvent(ctx, memory),
            {
              abortIfSuperseded: [active.id, archived.id, forgotten.id, otherTenantSuperseded.id],
            },
          );

          expect(result.written.map((w) => w.created)).toEqual([true, true]);
          expect(result.dropped).toEqual([]);
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(2);
          const createdEvents = (
            await listEventsForMemory(ctx, result.written[0]!.memory.id)
          ).filter((e) => e.kind === "created");
          expect(createdEvents).toHaveLength(1);
        });

        it("createMemoriesWithOutboxAndEvents は abortIfSuperseded に superseded な id が複数在れば、changed にその全件を載せる", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const [first, second] = await createTwoSupersededSources(
            store,
            ctx,
            "abort-if-superseded-batch-all",
          );

          const rejection = store.createMemoriesWithOutboxAndEvents!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "abort-if-superseded-batch-all-new",
                }),
                jobKinds: ["embed"],
              },
            ],
            (memory) => abortBatchCreatedEvent(ctx, memory),
            { abortIfSuperseded: [first.id, second.id] },
          );
          await expect(rejection).rejects.toMatchObject({
            name: "SourceMemoryStatusChangedError",
            method: "createMemoriesWithOutboxAndEvents",
          });
          expect(sortedChanged(await rejection.catch((e: unknown) => e))).toEqual(
            [
              [first.id, "superseded"],
              [second.id, "superseded"],
            ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
          );
        });

        it("createMemoriesWithOutboxAndEvents は abortIfSuperseded に superseded な id を含むと SourceMemoryStatusChangedError を投げ、何も書かない（Memory も outbox も created も残らない）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const supersededSource = await createSupersededSource(
            store,
            ctx,
            "abort-if-superseded-batch",
          );
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: "tenant-1" }),
          );
          const news = ["abort-if-superseded-batch-a", "abort-if-superseded-batch-b"].map(
            (contentHash) => ({
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                sourceObservationId: observation.id,
                extractorVersion: "v1",
                contentHash,
              }),
              jobKinds: ["embed" as const],
            }),
          );

          await expect(
            store.createMemoriesWithOutboxAndEvents!(
              ctx,
              news,
              (memory) => abortBatchCreatedEvent(ctx, memory),
              { abortIfSuperseded: [supersededSource.id] },
            ),
          ).rejects.toMatchObject({
            name: "SourceMemoryStatusChangedError",
            method: "createMemoriesWithOutboxAndEvents",
            changed: [{ id: supersededSource.id, observedStatus: "superseded" }],
          });

          // 候補ごとの巻き戻し（`dropped`）に化けていない——例外はそのまま投げられ、何も書かれていない。
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
          expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);

          // 空配列なら見直さず、今日どおり書く（created も積む）。
          const ok = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            news,
            (memory) => abortBatchCreatedEvent(ctx, memory),
            { abortIfSuperseded: [] },
          );
          expect(ok.written.map((w) => w.created)).toEqual([true, true]);
          expect(ok.dropped).toEqual([]);
          const createdEvents = (await listEventsForMemory(ctx, ok.written[0]!.memory.id)).filter(
            (e) => e.kind === "created",
          );
          expect(createdEvents).toHaveLength(1);
        });
      }
    } else if (supportsAbortIfSuperseded === false) {
      it("createMemoryWithOutbox は abortIfSuperseded を渡しても無視し、superseded な id があっても今日どおり書く", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const supersededSource = await createSupersededSource(
          store,
          ctx,
          "abort-if-superseded-ignored",
        );

        const result = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "abort-if-superseded-ignored-new",
          }),
          ["embed"],
          { abortIfSuperseded: [supersededSource.id] },
        );
        expect(result.created).toBe(true);
      });

      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories は abortIfSuperseded を渡しても無視し、superseded な id があっても今日どおり書く", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const supersededSource = await createSupersededSource(
            store,
            ctx,
            "abort-if-superseded-sup-ignored",
          );
          const target = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-if-superseded-sup-ignored-target",
            }),
          );

          const result = await store.supersedeWithNewMemories!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "abort-if-superseded-sup-ignored-new",
                }),
                jobKinds: [],
              },
            ],
            [
              {
                id: target.id,
                supersededByIndex: 0,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, target.id, target.digest),
              },
            ],
            { abortIfSuperseded: [supersededSource.id] },
          );
          expect(result.created[0]?.created).toBe(true);
          expect((await store.get(ctx, target.id))?.status).toBe("superseded");
        });
      }

      if (supportsCreateMemoriesWithOutboxAndEvents === true) {
        it("createMemoriesWithOutboxAndEvents は abortIfSuperseded を渡しても無視し、superseded な id があっても今日どおり書く", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const supersededSource = await createSupersededSource(
            store,
            ctx,
            "abort-if-superseded-batch-ignored",
          );

          const result = await store.createMemoriesWithOutboxAndEvents!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "abort-if-superseded-batch-ignored-new",
                }),
                jobKinds: ["embed"],
              },
            ],
            (memory) => abortBatchCreatedEvent(ctx, memory),
            { abortIfSuperseded: [supersededSource.id] },
          );
          expect(result.written.map((w) => w.created)).toEqual([true]);
        });
      }
    } else {
      // `supportsAbortIfSuperseded` を省略した adapter。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter`/`supportsLabels` の同じ分岐を参照。
      it(`⚠ 未検査: supportsAbortIfSuperseded が指定されていない — adapter "${name}" に対して opts.abortIfSuperseded の歯は検査していない`, () => {
        expect(supportsAbortIfSuperseded).toBeUndefined();
      });
    }

    if (supportsAbortIfAllConflicted === true) {
      if (supportsSupersedeWithNewMemories) {
        /** `abortIfAllConflicted` の歯が使う、CAS（`expectedStatus: "active"`）で弾かれる archived な記憶と、通る active な記憶。 */
        const casCases = async (store: MemoryStore, ctx: Ctx, tag: string) => {
          const archivedA = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `${tag}-archived-a`,
              status: "archived",
            }),
          );
          const archivedB = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `${tag}-archived-b`,
              status: "archived",
            }),
          );
          const live = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: `${tag}-live` }),
          );
          const supersede = (memory: Memory) => ({
            id: memory.id,
            supersededByIndex: 0,
            expectedStatus: "active" as const,
            event: buildSupersedeEvent(ctx, memory.id, memory.digest),
          });
          // news は抽出キー（sourceObservationId + extractorVersion）を持つ——書かれたかどうかを
          // `listBySourceObservation` で読め、巻き戻さずに残った news は再送で `created: false` になる。
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId }),
          );
          const news = (contentHash: string) => [
            {
              input: buildNewMemoryFixture({
                tenantId: ctx.tenantId,
                contentHash,
                sourceObservationId: observation.id,
                extractorVersion: "v1",
              }),
              jobKinds: ["embed" as const],
            },
          ];
          return { archivedA, archivedB, live, observation, supersede, news };
        };

        it("supersedeWithNewMemories は abortIfAllConflicted: true で、supersede の対象が全部 CAS に弾かれたら news ごと巻き戻して SourceMemoryStatusChangedError を投げる", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { archivedA, archivedB, live, observation, supersede, news } = await casCases(
            store,
            ctx,
            "abort-all-conflicted",
          );
          const newsInput = news("abort-all-conflicted-new");

          const rejection = store.supersedeWithNewMemories!(
            ctx,
            newsInput,
            [supersede(archivedA), supersede(archivedB)],
            { abortIfAllConflicted: true },
          );
          await expect(rejection).rejects.toMatchObject({
            name: "SourceMemoryStatusChangedError",
            method: "supersedeWithNewMemories",
          });
          const error = (await rejection.catch((e: unknown) => e)) as {
            changed: Array<{ id: string; observedStatus: string }>;
          };
          expect(error.changed.map((c) => [c.id, c.observedStatus]).sort()).toEqual(
            [
              [archivedA.id, "archived"],
              [archivedB.id, "archived"],
            ].sort(),
          );

          // news は残っていない（Memory も outbox のジョブも）。
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
          expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);
          // 同じ news をもう一度（今度は通る supersede を混ぜて）書くと、新規に作られる（再送の `created: false` にならない）。
          const retry = await store.supersedeWithNewMemories!(
            ctx,
            newsInput,
            [supersede(archivedA), supersede(live)],
            { abortIfAllConflicted: true },
          );
          expect(retry.created[0]?.created).toBe(true);
        });

        it("supersedeWithNewMemories は abortIfAllConflicted: true でも、1件でも CAS を通れば部分成功する（弾かれた分は conflicted に積む）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { archivedA, live, supersede, news } = await casCases(
            store,
            ctx,
            "abort-all-conflicted-partial",
          );

          const result = await store.supersedeWithNewMemories!(
            ctx,
            news("abort-all-conflicted-partial-new"),
            [supersede(archivedA), supersede(live)],
            { abortIfAllConflicted: true },
          );

          expect(result.created[0]?.created).toBe(true);
          expect(result.conflicted.map((c) => c.id)).toEqual([archivedA.id]);
          expect((await store.get(ctx, live.id))?.status).toBe("superseded");
        });

        it("supersedeWithNewMemories は abortIfAllConflicted を省略・false にすると今日どおり（全部弾かれても例外にせず conflicted に積み、news は書く）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { archivedA, archivedB, supersede, news } = await casCases(
            store,
            ctx,
            "abort-all-conflicted-default",
          );

          const omitted = await store.supersedeWithNewMemories!(
            ctx,
            news("abort-all-conflicted-default-new-1"),
            [supersede(archivedA)],
          );
          expect(omitted.conflicted.map((c) => c.id)).toEqual([archivedA.id]);
          expect(omitted.created[0]?.created).toBe(true);

          const explicitFalse = await store.supersedeWithNewMemories!(
            ctx,
            news("abort-all-conflicted-default-new-2"),
            [supersede(archivedB)],
            { abortIfAllConflicted: false },
          );
          expect(explicitFalse.conflicted.map((c) => c.id)).toEqual([archivedB.id]);
          expect(explicitFalse.created[0]?.created).toBe(true);
        });

        it("supersedeWithNewMemories は abortIfAllConflicted: true でも、supersede が空配列なら断らず news を書く（「全部弾かれた」は対象が1件以上のときだけ）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { observation, news } = await casCases(store, ctx, "abort-all-conflicted-empty");

          const result = await store.supersedeWithNewMemories!(
            ctx,
            news("abort-all-conflicted-empty-new"),
            [],
            { abortIfAllConflicted: true },
          );

          expect(result.created[0]?.created).toBe(true);
          expect(result.superseded).toEqual([]);
          expect(result.conflicted).toEqual([]);
          expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(1);
        });
      } else {
        it("abortIfAllConflicted は supersedeWithNewMemories の opts であり、この adapter は supersedeWithNewMemories を実装していない（検査する口が無い）", async () => {
          const store = await createStore();
          expect(store.supersedeWithNewMemories).toBeUndefined();
        });
      }
    } else if (supportsAbortIfAllConflicted === false) {
      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories は abortIfAllConflicted: true を渡しても無視し、全件が CAS に弾かれても今日どおり conflicted に積んで news を書く", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const archived = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "abort-all-conflicted-ignored-archived",
              status: "archived",
            }),
          );

          const result = await store.supersedeWithNewMemories!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "abort-all-conflicted-ignored-new",
                }),
                jobKinds: [],
              },
            ],
            [
              {
                id: archived.id,
                supersededByIndex: 0,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, archived.id, archived.digest),
              },
            ],
            { abortIfAllConflicted: true },
          );
          expect(result.conflicted.map((c) => c.id)).toEqual([archived.id]);
          expect(result.created[0]?.created).toBe(true);
        });
      } else {
        it("abortIfAllConflicted は supersedeWithNewMemories の opts であり、この adapter は supersedeWithNewMemories を実装していない", async () => {
          const store = await createStore();
          expect(store.supersedeWithNewMemories).toBeUndefined();
        });
      }
    } else {
      // `supportsAbortIfAllConflicted` を省略した adapter。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter`/`supportsLabels` の同じ分岐を参照。
      it(`⚠ 未検査: supportsAbortIfAllConflicted が指定されていない — adapter "${name}" に対して opts.abortIfAllConflicted の歯は検査していない`, () => {
        expect(supportsAbortIfAllConflicted).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // purgeExpiredEvents（Issue #210、ADR 0115）。🔴 任意メソッド——
    // `supportsPurgeExpiredEvents` が false の adapter では、メソッドそのものが
    // 存在しないことだけを検査する。
    // -------------------------------------------------------------------

    /**
     * `updateStatusWithEvent` を、特定の `at`/`kind`/`memoryId` を持つ `memory_events` 行を
     * 1件積むためだけの道具として使う（`buildSupersedeEvent` と同じ発想。`MemoryStore`
     * interface には「任意の kind/at を持つイベントを1件足す」専用の口が無いため）。
     * 対象の `targetMemoryId` の `status` も同時に書き換わるが、この適合テストでは
     * `memory_events` の中身だけを見るので無害——複数回呼んでも `expectedStatus` を
     * 渡さないので CAS には引っかからない。
     */
    async function seedEvent(
      store: MemoryStore,
      ctx: Ctx,
      targetMemoryId: MemoryId,
      opts: { at: Date; kind?: NewMemoryEvent["kind"]; memoryId?: MemoryId | null },
    ): Promise<void> {
      await store.updateStatusWithEvent!(
        ctx,
        targetMemoryId,
        "archived",
        {},
        {
          tenantId: ctx.tenantId,
          memoryId: opts.memoryId !== undefined ? opts.memoryId : targetMemoryId,
          kind: opts.kind ?? "updated",
          at: opts.at,
          actor: { type: "system" },
          meta: { reason: "conformance-purge-fixture" },
        },
      );
    }

    if (supportsPurgeExpiredEvents) {
      it("purgeExpiredEvents は olderThan より古い行だけを消す（境界 at === olderThan は対象外）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-boundary" }),
        );
        const cutoff = new Date("2024-06-01T00:00:00.000Z");
        await seedEvent(store, ctx, memory.id, { at: new Date(cutoff.getTime() - 2000) }); // 古い→対象
        await seedEvent(store, ctx, memory.id, { at: new Date(cutoff.getTime() - 1000) }); // 古い→対象
        await seedEvent(store, ctx, memory.id, { at: cutoff }); // 境界ちょうど→対象外
        await seedEvent(store, ctx, memory.id, { at: new Date(cutoff.getTime() + 1000) }); // 新しい→対象外

        const result = await store.purgeExpiredEvents!(ctx, { olderThan: cutoff, limit: 10 });

        expect(result.purged).toBe(2);
        expect(result.reachedLimit).toBe(false);
        expect(result.dryRun).toBe(false);
        expect(result.oldestPurgedAt).toEqual(new Date(cutoff.getTime() - 2000));
        expect(result.newestPurgedAt).toEqual(new Date(cutoff.getTime() - 1000));

        const remaining = await listEventsForMemory(ctx, memory.id);
        expect(remaining.map((e) => e.at.getTime()).sort()).toEqual(
          [cutoff.getTime(), cutoff.getTime() + 1000].sort(),
        );
      });

      it("purgeExpiredEvents はテナント越境しない", async () => {
        const store = await createStore();
        const ctx1: Ctx = { tenantId: "tenant-purge-1" };
        const ctx2: Ctx = { tenantId: "tenant-purge-2" };
        const memory1 = await store.createMemory(
          ctx1,
          buildNewMemoryFixture({ tenantId: "tenant-purge-1", contentHash: "purge-cross-1" }),
        );
        const memory2 = await store.createMemory(
          ctx2,
          buildNewMemoryFixture({ tenantId: "tenant-purge-2", contentHash: "purge-cross-2" }),
        );
        const oldAt = new Date("2024-01-01T00:00:00.000Z");
        await seedEvent(store, ctx1, memory1.id, { at: oldAt });
        await seedEvent(store, ctx2, memory2.id, { at: oldAt });

        const cutoff = new Date("2024-06-01T00:00:00.000Z");
        const result = await store.purgeExpiredEvents!(ctx1, { olderThan: cutoff, limit: 10 });

        expect(result.purged).toBe(1);
        expect(await listEventsForMemory(ctx1, memory1.id)).toEqual([]);
        // tenant-purge-2 の行は無事（越境して消えていない）。
        expect(await listEventsForMemory(ctx2, memory2.id)).toHaveLength(1);
      });

      it("purgeExpiredEvents は limit を超えた対象を reachedLimit: true で知らせ、超えない呼び出しでは false になる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-limit" }),
        );
        const base = new Date("2024-01-01T00:00:00.000Z").getTime();
        // 5件、すべて cutoff より古い。
        for (let i = 0; i < 5; i++) {
          await seedEvent(store, ctx, memory.id, { at: new Date(base + i * 1000) });
        }
        const cutoff = new Date(base + 10_000);

        const first = await store.purgeExpiredEvents!(ctx, { olderThan: cutoff, limit: 3 });
        expect(first.purged).toBe(3);
        expect(first.reachedLimit).toBe(true);
        // 最も古い3件（i=0,1,2）が消え、i=3,4 が残る。
        expect(first.oldestPurgedAt).toEqual(new Date(base));
        expect(first.newestPurgedAt).toEqual(new Date(base + 2000));

        const second = await store.purgeExpiredEvents!(ctx, { olderThan: cutoff, limit: 10 });
        expect(second.purged).toBe(2);
        expect(second.reachedLimit).toBe(false);

        expect(await listEventsForMemory(ctx, memory.id)).toEqual([]);
      });

      it("purgeExpiredEvents は dryRun のとき1行も消さず、events_purged も1行も積まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-dry-run" }),
        );
        const oldAt = new Date("2024-01-01T00:00:00.000Z");
        await seedEvent(store, ctx, memory.id, { at: oldAt });
        const cutoff = new Date("2024-06-01T00:00:00.000Z");

        const purgedEventsBefore = await listPurgedEvents(ctx);

        const result = await store.purgeExpiredEvents!(ctx, {
          olderThan: cutoff,
          limit: 10,
          dryRun: true,
        });

        expect(result.dryRun).toBe(true);
        expect(result.purged).toBe(1); // 「消していたら1件消えていた」というプレビュー
        expect(result.oldestPurgedAt).toEqual(oldAt);
        expect(result.newestPurgedAt).toEqual(oldAt);

        // 1行も消えていない。
        expect(await listEventsForMemory(ctx, memory.id)).toHaveLength(1);
        // events_purged も1行も積まれていない。
        expect(await listPurgedEvents(ctx)).toEqual(purgedEventsBefore);
      });

      it("purgeExpiredEvents が積む events_purged は memoryId が null で、件数と期間を meta に持つ", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-summary" }),
        );
        const oldest = new Date("2024-01-01T00:00:00.000Z");
        const newest = new Date("2024-01-02T00:00:00.000Z");
        await seedEvent(store, ctx, memory.id, { at: oldest });
        await seedEvent(store, ctx, memory.id, { at: newest });
        const cutoff = new Date("2024-06-01T00:00:00.000Z");

        await store.purgeExpiredEvents!(ctx, { olderThan: cutoff, limit: 10 });

        const purgedEvents = await listPurgedEvents(ctx);
        expect(purgedEvents).toHaveLength(1);
        const summary = purgedEvents[0]!;
        expect(summary.kind).toBe("events_purged");
        expect(summary.memoryId).toBeNull();
        expect(summary.meta.purgedCount).toBe(2);
        expect(new Date(summary.meta.oldestPurgedAt as string).getTime()).toBe(oldest.getTime());
        expect(new Date(summary.meta.newestPurgedAt as string).getTime()).toBe(newest.getTime());
      });

      it("purgeExpiredEvents が積む events_purged の meta の oldestPurgedAt/newestPurgedAt/olderThan は ISO 8601 の文字列である（Issue #1412 A10）", async () => {
        // 縛るのは型（と形）だけ——値そのものの正しさは上の歯で既に検査している。
        // `meta` は JSON を通る欄（`packages/postgres` は jsonb 列に保存する）なので、
        // Date のまま持ち回る adapter があるとここで検出する（Issue #1211 の外の値は
        // adapter によって往復が違うが、`events_purged` の meta は core 自身が組み立てる
        // 値であり、adapter が選べる余地が無い）。
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-meta-iso8601" }),
        );
        const oldest = new Date("2024-01-01T00:00:00.000Z");
        const newest = new Date("2024-01-02T00:00:00.000Z");
        await seedEvent(store, ctx, memory.id, { at: oldest });
        await seedEvent(store, ctx, memory.id, { at: newest });
        const olderThan = new Date("2024-06-01T00:00:00.000Z");

        await store.purgeExpiredEvents!(ctx, { olderThan, limit: 10 });

        const purgedEvents = await listPurgedEvents(ctx);
        expect(purgedEvents).toHaveLength(1);
        const meta = purgedEvents[0]!.meta;
        const iso8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
        expect(typeof meta.oldestPurgedAt).toBe("string");
        expect(meta.oldestPurgedAt).toMatch(iso8601);
        expect(typeof meta.newestPurgedAt).toBe("string");
        expect(meta.newestPurgedAt).toMatch(iso8601);
        expect(typeof meta.olderThan).toBe("string");
        expect(meta.olderThan).toMatch(iso8601);
      });

      it("purgeExpiredEvents は kind='events_purged' 自身を対象から除外する（無限後退を避ける）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-no-regress" }),
        );
        const veryOld = new Date("2020-01-01T00:00:00.000Z");
        // 古い events_purged 行を直接仕込む（本来は掃除ジョブ自身が積むが、ここでは
        // 「以前の掃除で積まれた行が、今回の cutoff の範囲内にある」状況を再現する）。
        await seedEvent(store, ctx, memory.id, {
          at: veryOld,
          kind: "events_purged",
          memoryId: null,
        });
        // 掃除対象になりうる普通のイベントも1件。
        await seedEvent(store, ctx, memory.id, { at: veryOld });

        const cutoff = new Date("2024-06-01T00:00:00.000Z");
        const result = await store.purgeExpiredEvents!(ctx, { olderThan: cutoff, limit: 10 });

        // 対象は普通のイベント1件だけ——events_purged は除外される。
        expect(result.purged).toBe(1);

        const purgedEvents = await listPurgedEvents(ctx);
        // 仕込んだ古い events_purged（1件）+ 今回の掃除が積んだ新しい events_purged（1件）= 2件。
        // 仕込んだ方が消えていたら1件のままになる。
        expect(purgedEvents).toHaveLength(2);
        expect(purgedEvents.some((e) => e.at.getTime() === veryOld.getTime())).toBe(true);
      });
    } else {
      it("purgeExpiredEvents は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.purgeExpiredEvents).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // purgeExpiredRecalls（ADR 0404）。🔴 任意メソッド——`supportsPurgeExpiredRecalls` の3状態。
    // -------------------------------------------------------------------

    /** `createdAt` を指定して `recalls` の行を1件作る（`createRecall` の最小形）。 */
    async function seedRecall(store: MemoryStore, ctx: Ctx, createdAt: Date): Promise<string> {
      return store.createRecall(ctx, {
        tenantId: ctx.tenantId,
        subjectId: null,
        createdAt,
        query: { text: "purge-expired-recalls" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
    }

    if (supportsPurgeExpiredRecalls === true) {
      it("purgeExpiredRecalls は createdAt < olderThan の recall だけを消す（境界 createdAt === olderThan は対象外）", async () => {
        const store = await createStore();
        // 🔴 口が無い adapter が `true` を名乗ったら、ここで赤くなる。
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const cutoff = new Date("2025-06-01T00:00:00.000Z");
        const old = await seedRecall(store, ctx, new Date("2025-05-31T23:59:59.999Z"));
        const veryOld = await seedRecall(store, ctx, new Date("2020-01-01T00:00:00.000Z"));
        const boundary = await seedRecall(store, ctx, cutoff);
        const fresh = await seedRecall(store, ctx, new Date("2025-06-01T00:00:00.001Z"));

        const result = await store.purgeExpiredRecalls!(ctx, { olderThan: cutoff, limit: 10 });

        expect(result.purged).toBe(2);
        expect(result.reachedLimit).toBe(false);
        expect(result.dryRun).toBe(false);
        expect(result.oldestPurgedAt).toEqual(new Date("2020-01-01T00:00:00.000Z"));
        expect(result.newestPurgedAt).toEqual(new Date("2025-05-31T23:59:59.999Z"));
        expect(await store.getRecall(ctx, old)).toBeNull();
        expect(await store.getRecall(ctx, veryOld)).toBeNull();
        expect(await store.getRecall(ctx, boundary)).not.toBeNull();
        expect(await store.getRecall(ctx, fresh)).not.toBeNull();
      });

      it("purgeExpiredRecalls は対象が無ければ purged: 0 で、oldest/newest は null", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const kept = await seedRecall(store, ctx, new Date("2025-06-01T00:00:00.000Z"));

        const result = await store.purgeExpiredRecalls!(ctx, {
          olderThan: new Date("2025-06-01T00:00:00.000Z"),
          limit: 10,
        });

        expect(result).toEqual({
          purged: 0,
          purgedUsages: 0,
          reachedLimit: false,
          oldestPurgedAt: null,
          newestPurgedAt: null,
          dryRun: false,
        });
        expect(await store.getRecall(ctx, kept)).not.toBeNull();
      });

      it("purgeExpiredRecalls はテナント越境しない", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx1: Ctx = { tenantId: "tenant-1" };
        const ctx2: Ctx = { tenantId: "tenant-2" };
        const longAgo = new Date("2020-01-01T00:00:00.000Z");
        const mine = await seedRecall(store, ctx1, longAgo);
        const theirs = await seedRecall(store, ctx2, longAgo);

        const result = await store.purgeExpiredRecalls!(ctx1, {
          olderThan: new Date("2025-01-01T00:00:00.000Z"),
          limit: 10,
        });

        expect(result.purged).toBe(1);
        expect(await store.getRecall(ctx1, mine)).toBeNull();
        expect(await store.getRecall(ctx2, theirs)).not.toBeNull();
      });

      it("purgeExpiredRecalls は limit を超えた対象を reachedLimit: true で知らせ、古い順に消し、超えない呼び出しでは false になる", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
          ids.push(await seedRecall(store, ctx, new Date(Date.UTC(2020, 0, 1 + i))));
        }
        const olderThan = new Date("2025-01-01T00:00:00.000Z");

        const first = await store.purgeExpiredRecalls!(ctx, { olderThan, limit: 3 });
        expect(first.purged).toBe(3);
        expect(first.reachedLimit).toBe(true);
        // 古い3件だけが消え、新しい2件は残る。
        expect(await store.getRecall(ctx, ids[0]!)).toBeNull();
        expect(await store.getRecall(ctx, ids[2]!)).toBeNull();
        expect(await store.getRecall(ctx, ids[3]!)).not.toBeNull();
        expect(first.newestPurgedAt).toEqual(new Date(Date.UTC(2020, 0, 3)));

        // 残りちょうど limit 件は reachedLimit: false（purged === limit からの推測に頼らせない）。
        const second = await store.purgeExpiredRecalls!(ctx, { olderThan, limit: 2 });
        expect(second.purged).toBe(2);
        expect(second.reachedLimit).toBe(false);
      });

      it("purgeExpiredRecalls は dryRun のとき1行も消さず、消していたら何が起きたかを返す", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1" }),
        );
        const recallId = await seedRecall(store, ctx, new Date("2020-01-01T00:00:00.000Z"));
        await store.recordUsage(ctx, recallId, [memory.id]);

        const result = await store.purgeExpiredRecalls!(ctx, {
          olderThan: new Date("2025-01-01T00:00:00.000Z"),
          limit: 10,
          dryRun: true,
        });

        expect(result.dryRun).toBe(true);
        expect(result.purged).toBe(1);
        expect(result.purgedUsages).toBe(1);
        expect(await store.getRecall(ctx, recallId)).not.toBeNull();
        // 使用記録も残っている（再送は挿入が起きないので空配列）。
        expect((await store.recordUsage(ctx, recallId, [memory.id])).insertedMemoryIds).toEqual([]);
      });

      it("purgeExpiredRecalls は recall_usages を一緒に消し（purgedUsages）、Memory 本体・新しい recall の使用記録は残す", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memoryA = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-recalls-a" }),
        );
        const memoryB = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "purge-recalls-b" }),
        );
        const oldRecall = await seedRecall(store, ctx, new Date("2020-01-01T00:00:00.000Z"));
        const freshRecall = await seedRecall(store, ctx, new Date("2025-06-01T00:00:00.000Z"));
        await store.recordUsage(ctx, oldRecall, [memoryA.id, memoryB.id]);
        await store.recordUsage(ctx, freshRecall, [memoryA.id]);

        const result = await store.purgeExpiredRecalls!(ctx, {
          olderThan: new Date("2025-01-01T00:00:00.000Z"),
          limit: 10,
        });

        expect(result.purged).toBe(1);
        // 古い recall の使用記録2行が一緒に消えた。
        expect(result.purgedUsages).toBe(2);
        // Memory 本体は無傷。
        expect(await store.get(ctx, memoryA.id)).not.toBeNull();
        expect(await store.get(ctx, memoryB.id)).not.toBeNull();
        // 新しい recall の使用記録は残っている（再送は挿入が起きない）。
        expect((await store.recordUsage(ctx, freshRecall, [memoryA.id])).insertedMemoryIds).toEqual(
          [],
        );
      });

      it("purgeExpiredRecalls が消した recall へは、もう recordUsage できない（Postgres は外部キー違反、InMemory は同じ検査で例外）", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredRecalls).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1" }),
        );
        const recallId = await seedRecall(store, ctx, new Date("2020-01-01T00:00:00.000Z"));
        await store.recordUsage(ctx, recallId, [memory.id]);

        await store.purgeExpiredRecalls!(ctx, {
          olderThan: new Date("2025-01-01T00:00:00.000Z"),
          limit: 10,
        });

        await expect(store.recordUsage(ctx, recallId, [memory.id])).rejects.toThrow();
      });
    } else if (supportsPurgeExpiredRecalls === false) {
      it("purgeExpiredRecalls は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.purgeExpiredRecalls).toBeUndefined();
      });
    } else {
      it(`⚠ 未検査: supportsPurgeExpiredRecalls が指定されていない — adapter "${name}" に対して purgeExpiredRecalls の歯は検査していない`, () => {
        expect(supportsPurgeExpiredRecalls).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // purgeExpiredEventsByRetention（ADR 0354。歯は ADR 0546 で suite に足した。本文は ADR 0458 の A10 の歯）。
    // 🔴 任意メソッド——`supportsPurgeExpiredEventsByRetention` の3状態。保持期間は `setEventRetention`
    // フックで設定する（`MemoryStore` には設定する口が無い）。
    // -------------------------------------------------------------------

    if (supportsPurgeExpiredEventsByRetention === true) {
      const retentionHook = (): NonNullable<typeof setEventRetention> => {
        if (setEventRetention === undefined) {
          throw new Error(
            `adapter "${name}": supportsPurgeExpiredEventsByRetention: true には setEventRetention（テナントの保持期間を設定するフック）が要る`,
          );
        }
        return setEventRetention;
      };
      /** forgotten にして `forgotten` イベントを1本積んだ記憶（保持期間の歯が消す／消さないを見る対象）。 */
      const seedForgottenEvent = async (store: MemoryStore, ctx: Ctx, tag: string) => {
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: tag }),
        );
        await store.updateStatusWithEvent(
          ctx,
          memory.id,
          "forgotten",
          {},
          {
            tenantId: ctx.tenantId,
            memoryId: memory.id,
            kind: "forgotten",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            sizeBeforeBytes: null,
            meta: { reason: "conformance-test" },
          },
        );
        return memory;
      };
      // 実時間から40日進めた「いま」（`days: 30` の cutoff は、いま書いたイベントを十分に越える）。
      const farFuture = () => new Date(Date.now() + 40 * 86_400_000);

      it("purgeExpiredEventsByRetention は保持期間が未設定（unset）なら { kind: 'unset' } を返し、1行も消さない", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredEventsByRetention).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await seedForgottenEvent(store, ctx, "retention-unset");

        const outcome = await store.purgeExpiredEventsByRetention!(ctx, {
          now: farFuture(),
          limit: 10,
        });

        expect(outcome).toEqual({ kind: "unset" });
        expect(await listEventsForMemory(ctx, memory.id)).toHaveLength(1);
      });

      it("purgeExpiredEventsByRetention は保持期間が unlimited なら { kind: 'unlimited' } を返し、1行も消さない", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredEventsByRetention).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await seedForgottenEvent(store, ctx, "retention-unlimited");
        await retentionHook()(ctx, { kind: "unlimited" });

        const outcome = await store.purgeExpiredEventsByRetention!(ctx, {
          now: farFuture(),
          limit: 10,
        });

        expect(outcome).toEqual({ kind: "unlimited" });
        expect(await listEventsForMemory(ctx, memory.id)).toHaveLength(1);
      });

      it("purgeExpiredEventsByRetention は保持期間が日数なら { kind: 'executed', result } で now から遡った cutoff より古いイベントを消し、dryRun は1行も消さない", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredEventsByRetention).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await seedForgottenEvent(store, ctx, "retention-executed");
        await retentionHook()(ctx, { kind: "days", days: 30 });

        // 保持期間の内側（いま）では何も消えない。
        const within = await store.purgeExpiredEventsByRetention!(ctx, {
          now: new Date(),
          limit: 10,
        });
        expect(within).toMatchObject({ kind: "executed", result: { purged: 0 } });
        expect(await listEventsForMemory(ctx, memory.id)).toHaveLength(1);

        // 保持期間を過ぎた「いま」: dryRun は件数だけ返して消さない。
        const now = farFuture();
        const dry = await store.purgeExpiredEventsByRetention!(ctx, {
          now,
          limit: 10,
          dryRun: true,
        });
        expect(dry).toMatchObject({ kind: "executed", result: { purged: 1, dryRun: true } });
        expect(await listEventsForMemory(ctx, memory.id)).toHaveLength(1);

        const real = await store.purgeExpiredEventsByRetention!(ctx, { now, limit: 10 });
        expect(real).toMatchObject({ kind: "executed", result: { purged: 1, dryRun: false } });
        expect(
          (await listEventsForMemory(ctx, memory.id)).filter((e) => e.kind === "forgotten"),
        ).toHaveLength(0);
      });

      it("purgeExpiredEventsByRetention は日数の境界を日単位でずらさない（days: 30 なら 30 日より新しいものは残し、30 日より古いものは消す）", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredEventsByRetention).toBe("function");
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await seedForgottenEvent(store, ctx, "retention-boundary");
        await retentionHook()(ctx, { kind: "days", days: 30 });
        const forgottenEvent = (await listEventsForMemory(ctx, memory.id)).find(
          (e) => e.kind === "forgotten",
        );
        expect(forgottenEvent).toBeDefined();
        const at = forgottenEvent!.at.getTime();
        const hour = 3_600_000;

        // 書いてから 30 日に1時間足りない: 保持期間の内側なので消さない（cutoff が +1 日側へずれると消してしまう）。
        const inside = await store.purgeExpiredEventsByRetention!(ctx, {
          now: new Date(at + 30 * 86_400_000 - hour),
          limit: 10,
          dryRun: true,
        });
        expect(inside).toMatchObject({ kind: "executed", result: { purged: 0, dryRun: true } });

        // 書いてから 30 日を1時間超えた: 保持期間の外なので消す（cutoff が -1 日側へずれると消し損ねる）。
        const outside = await store.purgeExpiredEventsByRetention!(ctx, {
          now: new Date(at + 30 * 86_400_000 + hour),
          limit: 10,
          dryRun: true,
        });
        expect(outside).toMatchObject({ kind: "executed", result: { purged: 1, dryRun: true } });
        expect(
          (await listEventsForMemory(ctx, memory.id)).filter((e) => e.kind === "forgotten"),
        ).toHaveLength(1);
      });

      it("purgeExpiredEventsByRetention は他テナントの保持期間の設定を読まない（設定していないテナントは unset のまま）", async () => {
        const store = await createStore();
        expect(typeof store.purgeExpiredEventsByRetention).toBe("function");
        const ctxA: Ctx = { tenantId: "tenant-1" };
        const ctxB: Ctx = { tenantId: "tenant-2" };
        const memoryA = await seedForgottenEvent(store, ctxA, "retention-tenant-a");
        const memoryB = await seedForgottenEvent(store, ctxB, "retention-tenant-b");
        await retentionHook()(ctxA, { kind: "days", days: 30 });

        const outcomeB = await store.purgeExpiredEventsByRetention!(ctxB, {
          now: farFuture(),
          limit: 10,
        });

        expect(outcomeB).toEqual({ kind: "unset" });
        expect(await listEventsForMemory(ctxB, memoryB.id)).toHaveLength(1);
        // A の設定で A を消しても、B のイベントは消えない。
        const outcomeA = await store.purgeExpiredEventsByRetention!(ctxA, {
          now: farFuture(),
          limit: 10,
        });
        expect(outcomeA).toMatchObject({ kind: "executed", result: { purged: 1 } });
        expect(
          (await listEventsForMemory(ctxA, memoryA.id)).filter((e) => e.kind === "forgotten"),
        ).toHaveLength(0);
        expect(await listEventsForMemory(ctxB, memoryB.id)).toHaveLength(1);
      });
    } else if (supportsPurgeExpiredEventsByRetention === false) {
      it("purgeExpiredEventsByRetention は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.purgeExpiredEventsByRetention).toBeUndefined();
      });
    } else {
      it(`⚠ 未検査: supportsPurgeExpiredEventsByRetention が指定されていない — adapter "${name}" に対して purgeExpiredEventsByRetention の歯は検査していない`, () => {
        expect(supportsPurgeExpiredEventsByRetention).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // archiveDecayed（ADR 0114: docs/memory-model.md §11 行8 の掃引、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsArchiveDecayed) {
      it("archiveDecayed は status='active' かつ decayFloorAt <= now（境界を含む）の Memory だけを archived にし、archived イベントを積む", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");

        const decayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-target",
            decayFloorAt: new Date(now.getTime() - 1_000),
          }),
        );
        // 境界そのもの（decayFloorAt === now）も対象に含む——`<=`、境界を含む。
        const boundary = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-boundary",
            decayFloorAt: now,
          }),
        );
        const notYetDecayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-not-yet",
            decayFloorAt: new Date(now.getTime() + 1_000),
          }),
        );

        const result = await store.archiveDecayed!(ctx, { now, limit: 10 });

        const decayedAfter = await store.get(ctx, decayed.id);
        const boundaryAfter = await store.get(ctx, boundary.id);
        const notYetAfter = await store.get(ctx, notYetDecayed.id);
        const decayedEvents = await listEventsForMemory(ctx, decayed.id);
        const notYetEvents = await listEventsForMemory(ctx, notYetDecayed.id);

        expect({
          archivedIds: new Set(result.archived.map((a) => a.memoryId)),
          reachedLimit: result.reachedLimit,
          decayedStatus: decayedAfter?.status,
          boundaryStatus: boundaryAfter?.status,
          notYetStatus: notYetAfter?.status,
          decayedEventKinds: decayedEvents.map((e) => e.kind),
          // digestSnapshot は「更新前」の digest と一致すること（docs/memory-model.md §9）。
          decayedEventDigestSnapshot: decayedEvents[0]?.digestSnapshot,
          notYetEvents,
        }).toEqual({
          archivedIds: new Set([decayed.id, boundary.id]),
          reachedLimit: false,
          decayedStatus: "archived",
          boundaryStatus: "archived",
          notYetStatus: "active",
          decayedEventKinds: ["archived"],
          decayedEventDigestSnapshot: decayed.digest,
          notYetEvents: [],
        });
      });

      /**
       * [Issue #1237](https://github.com/takecchi/mnemora/issues/1237)「案1」: `archived`
       * イベントの `at` は `opts.now`（呼び出し側が渡した「いま」）と同じ値でなければならない
       * ——壁時計（`new Date()`）ではない。既定 `'wall'` の掃引は `decay_floor_at <= opts.now`
       * で選ぶので、`opts.now` を壁時計と大きくずらしても「選ぶ基準」と「イベントの時刻」が
       * 食い違わないことをここで縛る。
       */
      it("archiveDecayed が積む archived イベントの at は opts.now と同じ値になる（壁時計ではない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // 壁時計から大きく離れた `now` を選ぶことで、実装が `now()`/`new Date()`
        // （壁時計）へこっそり倒れていないかを検出できるようにする。
        const now = new Date("2031-01-01T00:00:00.000Z");
        const decayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-at-opts-now",
            decayFloorAt: new Date(now.getTime() - 1_000),
          }),
        );

        await store.archiveDecayed!(ctx, { now, limit: 10 });
        const events = await listEventsForMemory(ctx, decayed.id);
        expect(events.map((e) => ({ kind: e.kind, at: e.at }))).toEqual([
          { kind: "archived", at: now },
        ]);
      });

      it("archiveDecayed は active 以外（contested/superseded/forgotten/既に archived）を対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        const past = new Date(now.getTime() - 1_000);
        const statuses = ["contested", "superseded", "forgotten", "archived"] as const;
        // ADR 0140: status='contested' は contestedWithId 無しでは作れない。この歯の
        // 主題は archiveDecayed の status ゲートであって contested の一対一ではないので、
        // 対向として使うだけの companion を先に作る。**decayFloorAt を `now` より先に
        // 置く**——既定の fixture の decayFloorAt は `past` より古く、companion が active の
        // ままだと archiveDecayed 自身の対象に紛れ込み、この歯が検査したい「対象が
        // ちょうど4件（各 status に1件ずつ）」という前提を壊す。
        const future = new Date(now.getTime() + 1_000);
        const contestedCompanion = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-contested-companion",
            decayFloorAt: future,
          }),
        );

        const created = [];
        for (const [i, status] of statuses.entries()) {
          created.push(
            await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: `archive-decayed-status-${i}`,
                status,
                contestedWithId: status === "contested" ? contestedCompanion.id : undefined,
                decayFloorAt: past,
              }),
            ),
          );
        }

        const result = await store.archiveDecayed!(ctx, { now, limit: 10 });

        const afterStatuses = [];
        for (const memory of created) {
          afterStatuses.push((await store.get(ctx, memory.id))?.status);
        }

        expect({ archived: result.archived, afterStatuses }).toEqual({
          archived: [],
          afterStatuses: [...statuses],
        });
      });

      it("archiveDecayed は decayFloorAt 昇順（最も古く遠ざかったものから）で limit 件までに絞る", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        // オフセットを作成順とわざと入れ替える——挿入順ではなく decayFloorAt の値で
        // ソートされていることを確かめるため。
        const offsetsSeconds = [3, 1, 2];
        const memories = [];
        for (const [i, offsetSeconds] of offsetsSeconds.entries()) {
          memories.push(
            await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: `archive-decayed-order-${i}`,
                decayFloorAt: new Date(now.getTime() - offsetSeconds * 1_000),
              }),
            ),
          );
        }
        // 昇順で期待される順序: 3秒前(memories[0]) → 2秒前(memories[2]) → 1秒前(memories[1])。

        const result = await store.archiveDecayed!(ctx, { now, limit: 2 });

        expect({
          archivedIds: result.archived.map((a) => a.memoryId),
          reachedLimit: result.reachedLimit,
        }).toEqual({
          archivedIds: [memories[0]!.id, memories[2]!.id],
          reachedLimit: true,
        });
      });

      it("archiveDecayed は対象がちょうど limit 件なら reachedLimit が true になる（『まだあるかもしれない』の意味であり、実際にまだあるとは限らない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        for (let i = 0; i < 2; i += 1) {
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: `archive-decayed-exact-${i}`,
              decayFloorAt: new Date(now.getTime() - 1_000),
            }),
          );
        }

        const result = await store.archiveDecayed!(ctx, { now, limit: 2 });

        expect({ count: result.archived.length, reachedLimit: result.reachedLimit }).toEqual({
          count: 2,
          reachedLimit: true,
        });
      });

      it("archiveDecayed は対象が0件でも例外を投げない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        const result = await store.archiveDecayed!(ctx, {
          now: new Date("2026-06-01T00:00:00.000Z"),
          limit: 10,
        });

        expect(result).toEqual({ archived: [], reachedLimit: false });
      });

      it("archiveDecayed は他テナントの Memory を対象にしない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        const past = new Date(now.getTime() - 1_000);

        const memoryA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "archive-decayed-tenant-a",
            decayFloorAt: past,
          }),
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "archive-decayed-tenant-b",
            decayFloorAt: past,
          }),
        );

        const result = await store.archiveDecayed!(ctxA, { now, limit: 10 });

        const afterA = await store.get(ctxA, memoryA.id);
        const afterB = await store.get(ctxB, memoryB.id);

        expect({
          archivedIds: result.archived.map((a) => a.memoryId),
          statusA: afterA?.status,
          statusB: afterB?.status,
        }).toEqual({ archivedIds: [memoryA.id], statusA: "archived", statusB: "active" });
      });

      it("archiveDecayed を同じ範囲へ二度呼んでも、一度 archived になった行は二度拾われない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-repeat",
            decayFloorAt: new Date(now.getTime() - 1_000),
          }),
        );

        const first = await store.archiveDecayed!(ctx, { now, limit: 10 });
        const second = await store.archiveDecayed!(ctx, { now, limit: 10 });

        expect({ firstCount: first.archived.length, second }).toEqual({
          firstCount: 1,
          second: { archived: [], reachedLimit: false },
        });
      });

      // -----------------------------------------------------------------
      // [ADR 0165](../../../docs/decisions/0165-decay-activity-clock.md) 決めたこと15
      // （Issue #305）: `opts.clock` の2軸。
      //
      // ⚠ **境界の非対称を1バイトも変えずに写す**（決めたこと14）: ゲート
      // （`VectorFilter.decayFloorSeqAfter`、`vector-store-conformance.ts`）は狭義の `>`
      // （境界は落ちる）、掃引はここで見るとおり境界を含む `<=`。片方だけ `>=` にする
      // 実装ミスは、境界1件のズレとして歯に出ないまま紛れ込みうる——だから両方に
      // 同じ形の境界の歯を置く。
      // -----------------------------------------------------------------

      it("archiveDecayed(clock: 'activity') は decayFloorSeq <= nowSeq（境界を含む）の Memory だけを対象にする。decayFloorSeq が NULL の行は対象にしない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        const nowSeq = 1000;

        const decayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-target",
            decayFloorAt: now, // 壁時計は無関係であることを示すため、あえて境界に置く。
            decayFloorSeq: nowSeq - 1,
          }),
        );
        // 境界そのもの（decayFloorSeq === nowSeq）も対象に含む——`<=`、境界を含む
        // （`decayFloorAtAfter`/`decay_floor_at <= now` の境界の歯と同じ形）。
        const boundary = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-boundary",
            decayFloorAt: now,
            decayFloorSeq: nowSeq,
          }),
        );
        const notYetDecayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-not-yet",
            decayFloorAt: now,
            decayFloorSeq: nowSeq + 1,
          }),
        );
        // decayFloorSeq が NULL（この軸を使っていない）の行は 'activity' 単独では対象外
        // （ADR 0165 決めたこと4「NULL はこの軸には床が無い」——掃引側も NULL を拾わない）。
        const nullSeq = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-null",
            decayFloorAt: now,
          }),
        );

        const result = await store.archiveDecayed!(ctx, {
          now,
          nowSeq,
          clock: "activity",
          limit: 10,
        });

        const archivedIds = new Set(result.archived.map((a) => a.memoryId));
        expect(archivedIds).toEqual(new Set([decayed.id, boundary.id]));
        expect((await store.get(ctx, notYetDecayed.id))?.status).toBe("active");
        expect((await store.get(ctx, nullSeq.id))?.status).toBe("active");
      });

      /**
       * ⭐ ADR 0165 決めたこと8: **`limit` が効くとき、`'activity'` は活動軸の昇順で選ぶ。**
       *
       * **なぜ歯にするか**: `packages/postgres` 側では、この並び順が
       * `idx_memories_recall_gate_seq` を掃引で引けるかどうかを決めている。
       * 【実測】2026-09-16、掃引を `decay_floor_at` 順のままにしていたとき、CI の
       * `archive-decayed-index.test.ts`「適用可能性（活動時計）」が実際に赤くなった
       * （プランナが壁時計側の索引を選び、`decay_floor_seq` が Filter に落ちた）。
       * ⟹ **この歯が緑であることは、向こうの索引が引けることの前提条件である。**
       *
       * ⚠ **返り値 `archived` の並び順は `decayFloorAt` 昇順のまま**（全 clock 共通）。
       * ここが固定しているのは「*どの行が選ばれるか*」であって「どの順で返るか」ではない。
       * だから **`decayFloorAt` を活動軸と逆向きに置いて**、両者が混ざらないようにしてある。
       */
      it("archiveDecayed(clock: 'activity') は limit が効くとき decayFloorSeq 昇順で選ぶ（decayFloorAt 昇順ではない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        const nowSeq = 1000;

        // ⭐ 活動軸の昇順と壁時計の昇順が **逆向き** になるように置く。
        //   seq が小さい（＝もっとも沈んでいる）ものほど decayFloorAt が新しい。
        const seqFirst = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-order-1",
            decayFloorAt: new Date(now.getTime() - 1_000),
            decayFloorSeq: 10,
          }),
        );
        const seqSecond = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-order-2",
            decayFloorAt: new Date(now.getTime() - 2_000),
            decayFloorSeq: 20,
          }),
        );
        const seqThird = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-seq-order-3",
            decayFloorAt: new Date(now.getTime() - 3_000),
            decayFloorSeq: 30,
          }),
        );

        const result = await store.archiveDecayed!(ctx, {
          now,
          nowSeq,
          clock: "activity",
          limit: 2,
        });

        // 活動軸の昇順で 10, 20 が選ばれる。
        // ⛔ 壁時計の昇順なら seqThird（-3000）と seqSecond（-2000）が選ばれるはずで、
        //    この歯はそれを排除している。
        expect(new Set(result.archived.map((a) => a.memoryId))).toEqual(
          new Set([seqFirst.id, seqSecond.id]),
        );
        expect((await store.get(ctx, seqThird.id))?.status).toBe("active");
        expect(result.reachedLimit).toBe(true);

        // 返り値の並びは `decayFloorAt` 昇順のまま（選び方とは別の契約）。
        expect(result.archived.map((a) => a.memoryId)).toEqual([seqSecond.id, seqFirst.id]);
      });

      it("archiveDecayed(clock: 'either') は AND——両方の軸で沈んでいる Memory だけを対象にする（ゲートの OR とは逆向き）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const now = new Date("2026-06-01T00:00:00.000Z");
        const nowSeq = 1000;
        const decayedAt = new Date(now.getTime() - 1_000);
        const notYetAt = new Date(now.getTime() + 1_000);

        const bothDecayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-either-both",
            decayFloorAt: decayedAt,
            decayFloorSeq: nowSeq - 1,
          }),
        );
        const onlyWallDecayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-either-wall-only",
            decayFloorAt: decayedAt,
            decayFloorSeq: nowSeq + 1,
          }),
        );
        const onlySeqDecayed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "archive-decayed-either-seq-only",
            decayFloorAt: notYetAt,
            decayFloorSeq: nowSeq - 1,
          }),
        );

        const result = await store.archiveDecayed!(ctx, {
          now,
          nowSeq,
          clock: "either",
          limit: 10,
        });

        expect(new Set(result.archived.map((a) => a.memoryId))).toEqual(new Set([bothDecayed.id]));
        expect((await store.get(ctx, onlyWallDecayed.id))?.status).toBe("active");
        expect((await store.get(ctx, onlySeqDecayed.id))?.status).toBe("active");
      });
    } else {
      it("archiveDecayed は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.archiveDecayed).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // purgeMemory（Issue #198 / ADR 0124: 物理削除、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsPurgeMemory) {
      it("purgeMemory は forgotten な Memory の content/digest をトゥームストーンで上書きし、purgedAt を設定し、status は動かさず、purged イベントを積む", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-basic",
            status: "forgotten",
            content: "秘密の本文",
            digest: "元の要旨",
          }),
        );

        const { memory: returned, event } = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        const after = await store.get(ctx, memory.id);
        const events = await listEventsForMemory(ctx, memory.id);

        expect({
          returnedContent: returned.content,
          returnedDigest: returned.digest,
          returnedStatus: returned.status,
          returnedPurgedAt: returned.purgedAt instanceof Date,
          afterContent: after?.content,
          afterDigest: after?.digest,
          afterStatus: after?.status,
          afterPurgedAt: after?.purgedAt instanceof Date,
          eventKind: event.kind,
          eventDigestSnapshot: event.digestSnapshot,
          eventKinds: events.map((e) => e.kind),
        }).toEqual({
          returnedContent: "[purged]",
          returnedDigest: "[purged]",
          returnedStatus: "forgotten",
          returnedPurgedAt: true,
          afterContent: "[purged]",
          afterDigest: "[purged]",
          afterStatus: "forgotten",
          afterPurgedAt: true,
          eventKind: "purged",
          eventDigestSnapshot: null,
          eventKinds: ["purged"],
        });
      });

      // ADR 0712: purge は、その記憶の監査イベントに残った要旨の写し（digestSnapshot）も消す。行（いつ何が起きたか）は残す。
      // 呼び出し側が event.digestSnapshot に元の digest を渡しても、保存されるのは null である。
      it("purgeMemory は、その記憶の監査イベントの digestSnapshot をすべて消し、行は残す（ADR 0712）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-erases-digest-snapshot",
            content: "消す本文",
            digest: "消す要旨",
          }),
        );
        await store.updateStatusWithEvent(
          ctx,
          memory.id,
          "forgotten",
          { expectedStatus: "active" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "forgotten",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: { reason: "利用者が消した" },
          },
        );
        expect(
          (await listEventsForMemory(ctx, memory.id)).map((e) => e.digestSnapshot ?? null),
        ).toEqual(["消す要旨"]);

        const { event } = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        const events = await listEventsForMemory(ctx, memory.id);
        expect({
          returnedDigestSnapshot: event.digestSnapshot ?? null,
          rows: events.map((e) => ({
            kind: e.kind,
            digestSnapshot: e.digestSnapshot ?? null,
            meta: e.meta,
          })),
          leaks: JSON.stringify(events).includes("消す要旨"),
        }).toEqual({
          returnedDigestSnapshot: null,
          rows: [
            { kind: "forgotten", digestSnapshot: null, meta: { reason: "利用者が消した" } },
            { kind: "purged", digestSnapshot: null, meta: {} },
          ],
          leaks: false,
        });
      });

      // ADR 0712 の対照: 消すのは purge した記憶の分だけ。同じテナントの別の記憶（forget しただけの記憶を含む）と、
      // 別のテナントの記憶の監査イベントは、行も digestSnapshot もそのまま残る。
      it("purgeMemory は、他の記憶の監査イベントの digestSnapshot を消さない（ADR 0712）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const otherCtx: Ctx = { tenantId: "tenant-2" };
        const forgetWithEvent = async (c: Ctx, contentHash: string, digest: string) => {
          const m = await store.createMemory(
            c,
            buildNewMemoryFixture({ tenantId: c.tenantId, contentHash, digest }),
          );
          await store.updateStatusWithEvent(
            c,
            m.id,
            "forgotten",
            { expectedStatus: "active" },
            {
              tenantId: c.tenantId,
              memoryId: m.id,
              kind: "forgotten",
              actor: { type: "system" },
              digestSnapshot: m.digest,
              meta: {},
            },
          );
          return m;
        };
        const target = await forgetWithEvent(ctx, "purge-collateral-target", "消す要旨");
        const forgottenOnly = await forgetWithEvent(
          ctx,
          "purge-collateral-forgotten",
          "忘れただけの要旨",
        );
        const otherTenant = await forgetWithEvent(
          otherCtx,
          "purge-collateral-other",
          "別テナントの要旨",
        );
        const active = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-collateral-active",
            digest: "生きている要旨",
          }),
        );
        await store.updateStatusWithEvent(
          ctx,
          active.id,
          "archived",
          { expectedStatus: "active" },
          {
            tenantId: "tenant-1",
            memoryId: active.id,
            kind: "archived",
            actor: { type: "system" },
            digestSnapshot: active.digest,
            meta: {},
          },
        );

        await store.purgeMemory!(
          ctx,
          target.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: target.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: target.digest,
            meta: {},
          },
        );

        const snapshots = async (c: Ctx, id: MemoryId) =>
          (await listEventsForMemory(c, id)).map((e) => [e.kind, e.digestSnapshot ?? null]);
        expect({
          target: await snapshots(ctx, target.id),
          forgottenOnly: await snapshots(ctx, forgottenOnly.id),
          active: await snapshots(ctx, active.id),
          otherTenant: await snapshots(otherCtx, otherTenant.id),
        }).toEqual({
          target: [
            ["forgotten", null],
            ["purged", null],
          ],
          forgottenOnly: [["forgotten", "忘れただけの要旨"]],
          active: [["archived", "生きている要旨"]],
          otherTenant: [["forgotten", "別テナントの要旨"]],
        });
      });

      // ADR 0499（`updateStatus` の doc）: purge 済みの記憶（`status` は "forgotten" のまま `purgedAt` が入った行）は、
      // どの `expectedStatus` にも一致しない——"forgotten" にも。`updateStatusWithEvent`・`supersedeWithNewMemories` の
      // `supersede[].expectedStatus`（弾かれた対象は `conflicted` に載る）も同じ。
      // status だけで CAS を比べる実装は、"forgotten" を期待した呼び出しを通してしまう。
      it("updateStatus は purge 済みの記憶には expectedStatus: 'forgotten' でも MemoryStatusConflictError を投げ、行を変えない（ADR 0499）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purged-cas-update-status",
            status: "forgotten",
          }),
        );
        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        await expectRejectsWithStoreError(
          store.updateStatus(ctx, memory.id, "active", { expectedStatus: "forgotten" }),
          isMemoryStatusConflictError,
          "MemoryStatusConflictError",
        );

        const after = await store.get(ctx, memory.id);
        expect({ status: after?.status, purged: after?.purgedAt instanceof Date }).toEqual({
          status: "forgotten",
          purged: true,
        });
      });

      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories は purge 済みの対象を expectedStatus: 'forgotten' でも conflicted に積み、書き換えない（ADR 0499）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "purged-cas-supersede",
              status: "forgotten",
            }),
          );
          await store.purgeMemory!(
            ctx,
            memory.id,
            { content: "[purged]", digest: "[purged]" },
            {
              tenantId: "tenant-1",
              memoryId: memory.id,
              kind: "purged",
              actor: { type: "system" },
              digestSnapshot: memory.digest,
              meta: {},
            },
          );

          const result = await store.supersedeWithNewMemories!(
            ctx,
            [
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "purged-cas-supersede-news",
                }),
                jobKinds: [],
              },
            ],
            [
              {
                id: memory.id,
                supersededByIndex: 0,
                expectedStatus: "forgotten",
                event: buildSupersedeEvent(ctx, memory.id, memory.digest),
              },
            ],
          );

          expect(result.conflicted).toEqual([{ id: memory.id, observedStatus: "forgotten" }]);
          expect(result.superseded).toEqual([]);
          const after = await store.get(ctx, memory.id);
          expect({ status: after?.status, supersededById: after?.supersededById ?? null }).toEqual({
            status: "forgotten",
            supersededById: null,
          });
        });
      }

      /**
       * ADR 0639: `Runtime.observe` の冪等な再送の内訳（`ObserveResult.resend`）は、
       * `listBySourceObservationAllVersions` が purge 済みの行（`status: 'forgotten'` のまま `purgedAt` が入った行）も
       * 返すことに頼る。`status` でも `purgedAt` でも絞らない（「status を問わず返す」の約束の、purge 済みの行への適用）。
       */
      it("listBySourceObservationAllVersions は purge 済みの行（purgedAt 付き）も返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const kept = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash: "hash-allversions-purged-kept",
          }),
        );
        const toPurge = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash: "hash-allversions-purged",
            status: "forgotten",
          }),
        );
        await store.purgeMemory!(
          ctx,
          toPurge.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: toPurge.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: toPurge.digest,
            meta: {},
          },
        );

        const listed = await store.listBySourceObservationAllVersions(ctx, observation.id);
        const byId = new Map(listed.map((m) => [m.id, m]));
        expect(listed).toHaveLength(2);
        expect(byId.get(kept.id)?.purgedAt ?? null).toBeNull();
        expect(byId.get(toPurge.id)?.status).toBe("forgotten");
        expect(byId.get(toPurge.id)?.purgedAt).toBeInstanceOf(Date);
      });

      /**
       * [Issue #1237](https://github.com/takecchi/mnemora/issues/1237)「案1」: `event.at` を
       * 渡すと、`purgedAt` にも同じ値を使う——1つの壁時計を2回読んで別の値になることが
       * ないよう、`purged_at` と `memory_events.at` は常に一致しなければならない。
       */
      it("purgeMemory は event.at を渡すと、purgedAt にも同じ値を使う", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-at",
            status: "forgotten",
          }),
        );
        const at = new Date("2020-01-01T00:00:00.000Z");

        const { memory: returned, event } = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            at,
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        expect(event.at).toEqual(at);
        expect(returned.purgedAt).toEqual(at);
      });

      /**
       * ⭐ 非破壊の確認: `event.at` を省略すると、今日どおり壁時計になる——**かつ**
       * `purgedAt` と `memory_events.at` は同じ壁時計の読み取りでなければならない
       * （2回 `new Date()` を呼んで別の値になることがない）。
       */
      it("purgeMemory は event.at を省略すると、purgedAt と event.at は同じ壁時計の値になる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-wall-now",
            status: "forgotten",
          }),
        );
        const startedAt = Date.now();

        const { memory: returned, event } = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        expect(returned.purgedAt).toEqual(event.at);
        expect(event.at.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
        expect(event.at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
      });

      it.each(["active", "archived", "superseded", "contested"] as const)(
        "purgeMemory は status=%s な Memory を対象にしない（MemoryPurgeConflictError）",
        async (status) => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          // ADR 0140: status='contested' は contestedWithId 無しでは作れない。この歯の
          // 主題は purgeMemory の CAS であって contested の一対一ではないので、
          // 対向として使うだけの companion を必要な場合にだけ用意する。
          const companion =
            status === "contested"
              ? await store.createMemory(
                  ctx,
                  buildNewMemoryFixture({
                    tenantId: "tenant-1",
                    contentHash: `purge-memory-status-${status}-companion`,
                  }),
                )
              : undefined;
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: `purge-memory-status-${status}`,
              status,
              contestedWithId: companion?.id,
            }),
          );

          await expectRejectsWithStoreError(
            store.purgeMemory!(
              ctx,
              memory.id,
              { content: "[purged]", digest: "[purged]" },
              {
                tenantId: "tenant-1",
                memoryId: memory.id,
                kind: "purged",
                actor: { type: "system" },
                digestSnapshot: memory.digest,
                meta: {},
              },
            ),
            isMemoryPurgeConflictError,
            "MemoryPurgeConflictError",
          );

          const after = await store.get(ctx, memory.id);
          expect(after?.status).toBe(status);
          expect(after?.content).toBe(memory.content);
        },
      );

      it("purgeMemory は既に purge 済みの Memory を対象にしない（MemoryPurgeConflictError、べき等性の要）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-already-purged",
            status: "forgotten",
          }),
        );
        const event: NewMemoryEvent = {
          tenantId: "tenant-1",
          memoryId: memory.id,
          kind: "purged",
          actor: { type: "system" },
          digestSnapshot: memory.digest,
          meta: {},
        };
        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          event,
        );

        await expectRejectsWithStoreError(
          store.purgeMemory!(ctx, memory.id, { content: "[purged]", digest: "[purged]" }, event),
          isMemoryPurgeConflictError,
          "MemoryPurgeConflictError",
        );

        const events = await listEventsForMemory(ctx, memory.id);
        expect(events.filter((e) => e.kind === "purged")).toHaveLength(1); // 2件目は積まれない
      });

      it("purgeMemory が2度目に投げる MemoryPurgeConflictError の observedStatus/observedPurgedAt は逐次の呼び出しに限った約束である（Issue #1412 コメント2）", async () => {
        // ⚠ 並行の下での正しさは検査しない（`MemoryPurgeConflictError` の doc コメント
        // と同じ注意——`observedStatus`/`observedPurgedAt` は「弾かれた後に読み直した値」）。
        // `observedPurgedAt` の宣言は `Date | null`（`packages/core/src/interfaces/memory-store.ts`）
        // ——公開の約束として instanceof Date と getTime() の一致の両方を見る。
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-conflict-fields",
            status: "forgotten",
          }),
        );
        const event: NewMemoryEvent = {
          tenantId: "tenant-1",
          memoryId: memory.id,
          kind: "purged",
          actor: { type: "system" },
          digestSnapshot: memory.digest,
          meta: {},
        };
        const firstPurge = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          event,
        );

        let caught: unknown;
        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          event,
        ).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(caught, isMemoryPurgeConflictError, "MemoryPurgeConflictError");
        const conflict = caught as MemoryPurgeConflictError;
        expect(conflict.memoryId).toBe(memory.id);
        expect(conflict.observedStatus).toBe("forgotten");
        expect(conflict.observedPurgedAt).toBeInstanceOf(Date);
        expect(conflict.observedPurgedAt?.getTime()).toBe(firstPurge.memory.purgedAt!.getTime());
      });

      it("purgeMemory は対象が存在しなければ「memory not found」を投げる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await expect(
          store.purgeMemory!(
            ctx,
            NONEXISTENT_MEMORY_ID,
            { content: "[purged]", digest: "[purged]" },
            {
              tenantId: "tenant-1",
              memoryId: NONEXISTENT_MEMORY_ID,
              kind: "purged",
              actor: { type: "system" },
              digestSnapshot: null,
              meta: {},
            },
          ),
        ).rejects.toThrow(/memory not found/);
      });

      it("purgeMemory は他テナントの Memory を対象にしない（memory not found）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const memoryA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "purge-memory-tenant-a",
            status: "forgotten",
          }),
        );

        await expect(
          store.purgeMemory!(
            ctxB,
            memoryA.id,
            { content: "[purged]", digest: "[purged]" },
            {
              tenantId: "tenant-b",
              memoryId: memoryA.id,
              kind: "purged",
              actor: { type: "system" },
              digestSnapshot: memoryA.digest,
              meta: {},
            },
          ),
        ).rejects.toThrow(/memory not found/);

        const afterA = await store.get(ctxA, memoryA.id);
        expect(afterA?.content).toBe(memoryA.content); // tenant-a 側は無傷
      });

      /**
       * [ADR 0375](../../../docs/decisions/0375-purge-scope-widened.md) 決定1（Issue #995）:
       * `content`/`digest` だけでなく `tags`・`attributes`・`claimKey` も purge で空にする
       * ——「その記憶の本文から直接たどれる派生物」を一緒に消す、という広げた契約の歯。
       */
      it("purgeMemory は tags・attributes・claim key を消す（ADR 0375 決定1）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-tags-attrs-claim-key",
            status: "forgotten",
            tags: ["secret-tag"],
            attributes: { owner: "alice" },
            claimKey: { subject: "user", predicate: "home_city" },
          }),
        );

        const { memory: returned } = await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );
        const after = await store.get(ctx, memory.id);

        expect({
          returnedTags: returned.tags,
          returnedAttributes: returned.attributes,
          returnedClaimKey: returned.claimKey,
          afterTags: after?.tags,
          afterAttributes: after?.attributes,
          afterClaimKey: after?.claimKey,
        }).toEqual({
          returnedTags: [],
          returnedAttributes: {},
          returnedClaimKey: null,
          afterTags: [],
          afterAttributes: {},
          afterClaimKey: null,
        });
      });

      if (supportsLabels) {
        /**
         * [ADR 0375](../../../docs/decisions/0375-purge-scope-widened.md) 決定2
         * （Issue #995）: purge はこの Memory の label の紐付けを外し、`status: 'proposed'`
         * のまま残る label の `proposedCount` を外した本数だけ減らす。**近似のままである**
         * ——他の Memory が同じ label を使い続けていれば、その分の `proposedCount` は残る
         * （ADR 0318「引き受けた負債」1）。
         */
        it("purgeMemory は label の紐付けを外し、proposed な label の proposedCount を減らす（ADR 0375 決定2）", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "purge-memory-label-unlink-target",
              status: "forgotten",
              tags: ["shared-tag"],
            }),
          );
          // 別の Memory が同じ label を使い続ける——purge されるのは片方だけ。
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "purge-memory-label-unlink-keep",
              tags: ["shared-tag"],
            }),
          );
          const before = (await store.listLabels!(ctx)).find((l) => l.name === "shared-tag");
          expect(before?.proposedCount).toBe(2);

          await store.purgeMemory!(
            ctx,
            memory.id,
            { content: "[purged]", digest: "[purged]" },
            {
              tenantId: "tenant-1",
              memoryId: memory.id,
              kind: "purged",
              actor: { type: "system" },
              digestSnapshot: memory.digest,
              meta: {},
            },
          );

          const after = (await store.listLabels!(ctx)).find((l) => l.name === "shared-tag");
          expect(after).toEqual({
            name: "shared-tag",
            status: "proposed",
            proposedCount: 1,
            registeredAt: null,
          });
        });
      }

      /**
       * [ADR 0375](../../../docs/decisions/0375-purge-scope-widened.md) 決定3・決定4
       * （Issue #994）: purge はこのテナントの `recalls` の目次帯（`IndexBand.digestBand`）
       * から、この `memoryId` のエントリを見つけて `digest` をトゥームストーンへ書き換える。
       * 他のエントリ・他テナントの行・`recalls.query`（決定4、`memoryId` で特定できない
       * ため対象外）は変えない。
       */
      it("purgeMemory は recalls.index_band の digestBand から、この memoryId の digest を伏せる（ADR 0375 決定3・決定4）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const otherCtx: Ctx = { tenantId: "tenant-other" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-index-band-target",
            status: "forgotten",
            digest: "秘密の目次帯要旨",
          }),
        );
        const untouched = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-index-band-untouched",
          }),
        );
        const recallUsage = {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic" as const,
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        };
        const recallId = await store.createRecall(ctx, {
          tenantId: "tenant-1",
          subjectId: null,
          query: { text: "q" },
          budget: null,
          omitted: [],
          usage: recallUsage,
          indexBand: {
            groups: [],
            totalInScope: 2,
            countKind: "exact",
            digestBand: [
              { memoryId: memory.id, digest: memory.digest },
              { memoryId: untouched.id, digest: untouched.digest, truncated: true },
            ],
          },
          explain: { stages: [] },
          returnedMemories: [],
        });
        // 他テナントの行が、たまたま同じ memoryId 文字列を index_band に持っていても、
        // テナントの境界の外は書き換えない（`WHERE tenant_id = ctx.tenantId` の歯）。
        const otherRecallId = await store.createRecall(otherCtx, {
          tenantId: "tenant-other",
          subjectId: null,
          query: { text: "q" },
          budget: null,
          omitted: [],
          usage: recallUsage,
          indexBand: {
            groups: [],
            totalInScope: 1,
            countKind: "exact",
            digestBand: [{ memoryId: memory.id, digest: memory.digest }],
          },
          explain: { stages: [] },
          returnedMemories: [],
        });

        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        const record = await store.getRecall(ctx, recallId);
        expect(record?.indexBand.digestBand).toEqual([
          { memoryId: memory.id, digest: "[purged]" },
          { memoryId: untouched.id, digest: untouched.digest, truncated: true },
        ]);

        const otherRecord = await store.getRecall(otherCtx, otherRecallId);
        expect(otherRecord?.indexBand.digestBand).toEqual([
          { memoryId: memory.id, digest: memory.digest },
        ]);
      });

      // `MemoryStore.purgeMemory` の TSDoc: `recalls.query` は purge の約束に含めない。この呼び出しは書き換えない。
      // 目次帯の digest だけを墓石へ書き換える実装が、同じ行の `query` まで伏せると、この歯が赤になる。
      it("purgeMemory は、その記憶を目次帯に持つ recall の query を書き換えない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-recall-query-kept",
            status: "forgotten",
            digest: "問いには関係の無い要旨",
          }),
        );
        const query = { text: "purge の前から在る問い" };
        const recallId = await store.createRecall(ctx, {
          tenantId: "tenant-1",
          subjectId: null,
          query,
          budget: null,
          omitted: [],
          usage: {
            chars: 0,
            estimatedTokens: 0,
            counter: "heuristic" as const,
            byTier: { full: 0, digest: 0, index: 0 },
            indexChars: 0,
          },
          indexBand: {
            groups: [],
            totalInScope: 1,
            countKind: "exact",
            digestBand: [{ memoryId: memory.id, digest: memory.digest }],
          },
          explain: { stages: [] },
          returnedMemories: [],
        });

        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        const record = await store.getRecall(ctx, recallId);
        expect(record?.indexBand.digestBand).toEqual([{ memoryId: memory.id, digest: "[purged]" }]);
        expect(record?.query).toEqual(query);
      });

      // `MemoryStore.purgeMemory` の TSDoc: claimKey は残る。監査ログの行は書き換えない。
      // claim key の衝突を記したイベントの `meta.note`（claimKey の主語・述語を含む JSON）が、purge で消えてはならない。
      it("purgeMemory は、claim key の衝突を記した監査イベントの meta.note を書き換えない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const claimKey = { subject: "user", predicate: "home_city" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "purge-memory-audit-note-kept",
            claimKey,
          }),
        );
        const note = JSON.stringify({ kind: "claim_key_conflict", claimKey });
        await store.updateStatusWithEvent(
          ctx,
          memory.id,
          "forgotten",
          {},
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "updated",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: { reason: "contested", note },
          },
        );

        await store.purgeMemory!(
          ctx,
          memory.id,
          { content: "[purged]", digest: "[purged]" },
          {
            tenantId: "tenant-1",
            memoryId: memory.id,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: memory.digest,
            meta: {},
          },
        );

        const events = await listEventsForMemory(ctx, memory.id);
        const notes = events.filter((e) => e.kind === "updated").map((e) => e.meta["note"]);
        expect(notes).toEqual([note]);
        expect(JSON.parse(notes[0] as string)).toMatchObject({ claimKey });
      });

      // ADR 0437 決定3: 既に purge 済みの行（v1.1.0 より前に purge した行）の残骸を消す `scrubPurged`。
      if (supportsScrubPurged === true) {
        const purgeMetaFor = (memoryId: string, digest: string) =>
          ({
            tenantId: "tenant-1",
            memoryId,
            kind: "purged",
            actor: { type: "system" },
            digestSnapshot: digest,
            meta: {},
          }) as const;
        const readLabel = async (store: MemoryStore, ctx: Ctx, name: string) =>
          (await store.listLabels!(ctx)).find((l) => l.name === name);

        it("scrubPurged: v1.0.x 相当の purge 済みの行の tags・attributes・claim key が消え、content/digest/purgedAt/status は変わらない", async () => {
          expect(
            seedLegacyPurgedRow,
            "supportsScrubPurged: true には seedLegacyPurgedRow が要る",
          ).toBeDefined();
          const store = await createStore();
          expect(store.scrubPurged).toBeDefined();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "scrub-purged-basic",
              status: "forgotten",
              tags: ["legacy-tag"],
              attributes: { owner: "alice" },
              claimKey: { subject: "user", predicate: "home_city" },
            }),
          );
          await seedLegacyPurgedRow!(ctx, memory.id);
          const legacy = await store.get(ctx, memory.id);
          // 前提: v1.0.x の状態が作れている（purge 済みなのに残骸が在る）。
          expect(legacy?.purgedAt).toBeInstanceOf(Date);
          expect(legacy?.tags).toEqual(["legacy-tag"]);

          await store.scrubPurged!(ctx, [memory.id]);

          const after = await store.get(ctx, memory.id);
          expect({
            tags: after?.tags,
            attributes: after?.attributes,
            claimKey: after?.claimKey,
            status: after?.status,
            content: after?.content,
            digest: after?.digest,
            purgedAt: after?.purgedAt?.getTime(),
          }).toEqual({
            tags: [],
            attributes: {},
            claimKey: null,
            status: "forgotten",
            content: legacy?.content,
            digest: legacy?.digest,
            purgedAt: legacy?.purgedAt?.getTime(),
          });
        });

        if (supportsLabels) {
          it("scrubPurged: label の紐付けを外し、proposedCount を外した本数だけ減らす。べき等で、二重に数え減らさない", async () => {
            expect(seedLegacyPurgedRow).toBeDefined();
            const store = await createStore();
            const ctx: Ctx = { tenantId: "tenant-1" };
            const legacy = await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "scrub-purged-label-legacy",
                status: "forgotten",
                tags: ["scrub-shared"],
              }),
            );
            await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "scrub-purged-label-keep",
                tags: ["scrub-shared"],
              }),
            );
            expect((await readLabel(store, ctx, "scrub-shared"))?.proposedCount).toBe(2);
            await seedLegacyPurgedRow!(ctx, legacy.id);
            // 今のコードで purge した行（残骸は purge 自身が消した）。数え減らしは purge の時点で済んでいる。
            const current = await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "scrub-purged-label-current",
                status: "forgotten",
                tags: ["scrub-shared"],
              }),
            );
            expect((await readLabel(store, ctx, "scrub-shared"))?.proposedCount).toBe(3);
            await store.purgeMemory!(
              ctx,
              current.id,
              { content: "[purged]", digest: "[purged]" },
              purgeMetaFor(current.id, current.digest),
            );
            expect((await readLabel(store, ctx, "scrub-shared"))?.proposedCount).toBe(2);

            await store.scrubPurged!(ctx, [legacy.id, current.id]);
            // 外したのは legacy の1本だけ——current の分を二重に減らさない。
            expect((await readLabel(store, ctx, "scrub-shared"))?.proposedCount).toBe(1);

            // べき等: 何度呼んでも変わらない（0 を割らない）。
            await store.scrubPurged!(ctx, [legacy.id, current.id]);
            await store.scrubPurged!(ctx, [legacy.id]);
            expect(await readLabel(store, ctx, "scrub-shared")).toEqual({
              name: "scrub-shared",
              status: "proposed",
              proposedCount: 1,
              registeredAt: null,
            });
          });
        }

        it("scrubPurged: 残骸の無い行は書き換えない（updatedAt も動かさない）", async () => {
          expect(seedLegacyPurgedRow).toBeDefined();
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "scrub-purged-noop",
              status: "forgotten",
              tags: ["noop-tag"],
            }),
          );
          await store.purgeMemory!(
            ctx,
            memory.id,
            { content: "[purged]", digest: "[purged]" },
            purgeMetaFor(memory.id, memory.digest),
          );
          const before = await store.get(ctx, memory.id);
          await new Promise((resolve) => setTimeout(resolve, 15));
          await store.scrubPurged!(ctx, [memory.id]);
          const after = await store.get(ctx, memory.id);
          expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
          expect(after).toEqual(before);
        });

        it("scrubPurged: 未 purge の行（forgotten でも active でも）と他テナントの行は、id を渡されても触らない", async () => {
          expect(seedLegacyPurgedRow).toBeDefined();
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const otherCtx: Ctx = { tenantId: "tenant-2" };
          const common = {
            tags: ["keep-tag"],
            attributes: { owner: "bob" },
            claimKey: { subject: "user", predicate: "home_city" },
          };
          const forgottenUnpurged = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "scrub-purged-unpurged-forgotten",
              status: "forgotten",
              ...common,
            }),
          );
          const active = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "scrub-purged-active",
              ...common,
            }),
          );
          const otherTenantLegacy = await store.createMemory(
            otherCtx,
            buildNewMemoryFixture({
              tenantId: "tenant-2",
              contentHash: "scrub-purged-other-tenant",
              status: "forgotten",
              ...common,
            }),
          );
          await seedLegacyPurgedRow!(otherCtx, otherTenantLegacy.id);
          const snapshotOf = async () => ({
            a: await store.get(ctx, forgottenUnpurged.id),
            b: await store.get(ctx, active.id),
            c: await store.get(otherCtx, otherTenantLegacy.id),
          });
          const before = await snapshotOf();
          expect(before.c?.tags).toEqual(["keep-tag"]);

          await store.scrubPurged!(ctx, [forgottenUnpurged.id, active.id, otherTenantLegacy.id]);

          expect(await snapshotOf()).toEqual(before);
          if (supportsLabels) {
            // 紐付けも外れていない（3件とも tags を持つので、label の件数は3本分のまま）。
            expect((await readLabel(store, ctx, "keep-tag"))?.proposedCount).toBe(2);
          }
        });

        it("scrubPurged: 存在しない id・形式不正な id・空配列は例外にしない", async () => {
          expect(seedLegacyPurgedRow).toBeDefined();
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          await expect(store.scrubPurged!(ctx, [])).resolves.toBeUndefined();
          await expect(
            store.scrubPurged!(ctx, ["not-a-uuid", "00000000-0000-4000-8000-000000000000"]),
          ).resolves.toBeUndefined();
        });
      } else if (supportsScrubPurged === false) {
        it("scrubPurged は任意メソッドであり、この adapter は実装していない", async () => {
          const store = await createStore();
          expect(store.scrubPurged).toBeUndefined();
        });
      } else {
        it(`⚠ 未検査: supportsScrubPurged が指定されていない — adapter "${name}" に対して scrubPurged の歯は検査していない`, () => {
          expect(supportsScrubPurged).toBeUndefined();
        });
      }
    } else {
      it("purgeMemory は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.purgeMemory).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // ADR 0140（Issue #243 続き・ADR 0136 決定3の実装）:
    // `status: 'contested'` を対向（`contestedWithId`）無しで書くことを、書き込み側で
    // 拒否する。`updateStatus`/`updateStatusWithEvent` には `contestedWithId` を渡す
    // 引数がそもそも無いため、この2メソッドは status='contested' を対象にした呼び出しを
    // **常に**拒否する。`createMemory`/`createMemoryWithOutbox`/`supersedeWithNewMemories`
    // （`news` 側）は `contestedWithId` が `null`/`undefined` のときにだけ拒否する——
    // 対向を明示した作成（既存 Memory を指す `contestedWithId` 付き）は引き続き許される。
    // -------------------------------------------------------------------

    it("createMemory は status='contested' かつ contestedWithId 無し を ContestedWithoutCompanionError で拒否する（何も書かれない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      await expectRejectsWithStoreError(
        store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            status: "contested",
            contentHash: "lone-contested-create",
          }),
        ),
        isContestedWithoutCompanionError,
        "ContestedWithoutCompanionError",
      );

      // 何も書かれていないことを、別クエリ（aggregateScope）で確かめる——例外の型だけでなく
      // 副作用の不在まで見る。
      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.totalInScope).toBe(0);
    });

    it("createMemory が投げる ContestedWithoutCompanionError の method/memoryId は 'createMemory'/null である（Issue #1412 コメント2）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      let caught: unknown;
      await store
        .createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            status: "contested",
            contentHash: "lone-contested-create-fields",
          }),
        )
        .catch((error: unknown) => {
          caught = error;
        });

      expectStoreError(caught, isContestedWithoutCompanionError, "ContestedWithoutCompanionError");
      const rejection = caught as ContestedWithoutCompanionError;
      expect(rejection.method).toBe("createMemory");
      expect(rejection.memoryId).toBeNull();
    });

    it("createMemory は status='contested' かつ contestedWithId が既存 Memory を指すなら受け付ける", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const companion = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "companion-for-create-ok" }),
      );

      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "contested",
          contestedWithId: companion.id,
          contentHash: "contested-with-companion",
        }),
      );

      expect(memory.status).toBe("contested");
      expect(memory.contestedWithId).toBe(companion.id);
    });

    it("createMemoryWithOutbox は status='contested' かつ contestedWithId 無し を ContestedWithoutCompanionError で拒否する（jobs も積まれない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      await expectRejectsWithStoreError(
        store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            status: "contested",
            contentHash: "lone-contested-create-outbox",
          }),
          ["embed"],
        ),
        isContestedWithoutCompanionError,
        "ContestedWithoutCompanionError",
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.totalInScope).toBe(0);
    });

    it("createMemoryWithOutbox が投げる ContestedWithoutCompanionError の method/memoryId は 'createMemoryWithOutbox'/null である（Issue #1412 コメント2）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      let caught: unknown;
      await store
        .createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            status: "contested",
            contentHash: "lone-contested-create-outbox-fields",
          }),
          ["embed"],
        )
        .catch((error: unknown) => {
          caught = error;
        });

      expectStoreError(caught, isContestedWithoutCompanionError, "ContestedWithoutCompanionError");
      const rejection = caught as ContestedWithoutCompanionError;
      expect(rejection.method).toBe("createMemoryWithOutbox");
      expect(rejection.memoryId).toBeNull();
    });

    it("updateStatus は status='contested' への書き込みを常に ContestedWithoutCompanionError で拒否する（対象は無傷）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "update-status-contested" }),
      );

      await expectRejectsWithStoreError(
        store.updateStatus(ctx, memory.id, "contested"),
        isContestedWithoutCompanionError,
        "ContestedWithoutCompanionError",
      );

      const after = await store.get(ctx, memory.id);
      expect(after?.status).toBe("active"); // 無傷
      expect(after?.contestedWithId ?? null).toBeNull();
    });

    it("updateStatus が投げる ContestedWithoutCompanionError の method/memoryId は 'updateStatus'/対象の id である（Issue #1412 コメント2）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "update-status-contested-fields",
        }),
      );

      let caught: unknown;
      await store.updateStatus(ctx, memory.id, "contested").catch((error: unknown) => {
        caught = error;
      });

      expectStoreError(caught, isContestedWithoutCompanionError, "ContestedWithoutCompanionError");
      const rejection = caught as ContestedWithoutCompanionError;
      expect(rejection.method).toBe("updateStatus");
      expect(rejection.memoryId).toBe(memory.id);
    });

    it("updateStatusWithEvent は status='contested' への書き込みを常に ContestedWithoutCompanionError で拒否し、イベントも1件も積まれない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "update-status-with-event-contested",
        }),
      );

      await expectRejectsWithStoreError(
        store.updateStatusWithEvent(
          ctx,
          memory.id,
          "contested",
          {},
          buildSupersedeEvent(ctx, memory.id, memory.digest),
        ),
        isContestedWithoutCompanionError,
        "ContestedWithoutCompanionError",
      );

      const after = await store.get(ctx, memory.id);
      expect(after?.status).toBe("active"); // 無傷
      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toHaveLength(0);
    });

    it("updateStatusWithEvent が投げる ContestedWithoutCompanionError の method/memoryId は 'updateStatusWithEvent'/対象の id である（Issue #1412 コメント2）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "update-status-with-event-contested-fields",
        }),
      );

      let caught: unknown;
      await store
        .updateStatusWithEvent(
          ctx,
          memory.id,
          "contested",
          {},
          buildSupersedeEvent(ctx, memory.id, memory.digest),
        )
        .catch((error: unknown) => {
          caught = error;
        });

      expectStoreError(caught, isContestedWithoutCompanionError, "ContestedWithoutCompanionError");
      const rejection = caught as ContestedWithoutCompanionError;
      expect(rejection.method).toBe("updateStatusWithEvent");
      expect(rejection.memoryId).toBe(memory.id);
    });

    if (supportsSupersedeWithNewMemories) {
      it("supersedeWithNewMemories は news のいずれかが status='contested' かつ contestedWithId 無し なら ContestedWithoutCompanionError で拒否し、news も supersede も一切起きない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const oldMemory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "supersede-guard-old",
          }),
        );

        await expectRejectsWithStoreError(
          store.supersedeWithNewMemories!(
            ctx,
            [
              // 🔴 先に有効な news を1件置く——違反する要素（index 1）へ到達する前に
              // 有効な要素（index 0）が書き込まれてしまう実装（事前検査を素通りし、
              // ループの途中で初めて落ちる）を、この順序でなければ見逃す。
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  contentHash: "supersede-guard-valid-news",
                }),
                jobKinds: [],
              },
              {
                input: buildNewMemoryFixture({
                  tenantId: "tenant-1",
                  status: "contested",
                  contentHash: "supersede-guard-lone-contested",
                }),
                jobKinds: [],
              },
            ],
            [
              {
                id: oldMemory.id,
                supersededByIndex: 0,
                expectedStatus: "active",
                event: buildSupersedeEvent(ctx, oldMemory.id, oldMemory.digest),
              },
            ],
          ),
          isContestedWithoutCompanionError,
          "ContestedWithoutCompanionError",
        );

        // supersede 対象も無傷（ロールバック済みと同じに見える）。
        const afterOld = await store.get(ctx, oldMemory.id);
        expect(afterOld?.status).toBe("active");
        // news 側（有効だった index 0 も含めて）も一切作られていない——事前検査が
        // 全要素を見てから初めて書き込みを始めることの歯。
        const aggregate = await store.aggregateScope(ctx, {});
        expect(aggregate.totalInScope).toBe(1); // oldMemory だけ
      });

      it("supersedeWithNewMemories が投げる ContestedWithoutCompanionError の method/memoryId は 'supersedeWithNewMemories'/null である（Issue #1412 コメント2）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const oldMemory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "supersede-guard-fields-old",
          }),
        );

        let caught: unknown;
        await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                status: "contested",
                contentHash: "supersede-guard-fields-lone-contested",
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: oldMemory.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, oldMemory.id, oldMemory.digest),
            },
          ],
        ).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(
          caught,
          isContestedWithoutCompanionError,
          "ContestedWithoutCompanionError",
        );
        const rejection = caught as ContestedWithoutCompanionError;
        expect(rejection.method).toBe("supersedeWithNewMemories");
        expect(rejection.memoryId).toBeNull();
      });
    }

    // -------------------------------------------------------------------
    // markContestedPair（Issue #197 / ADR 0134: 矛盾の検出・明示的操作、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsMarkContestedPair) {
      it("markContestedPair は両側 active な Memory を contested にし、contestedWithId を相互に設定し、両側に1件ずつイベントを積む", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "mark-contested-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "mark-contested-b" }),
        );

        const result = await store.markContestedPair!(
          ctx,
          {
            id: a.id,
            event: {
              tenantId: "tenant-1",
              memoryId: a.id,
              kind: "updated",
              actor: { type: "system" },
              digestSnapshot: a.digest,
              meta: { reason: "contested" },
            },
          },
          {
            id: b.id,
            event: {
              tenantId: "tenant-1",
              memoryId: b.id,
              kind: "updated",
              actor: { type: "system" },
              digestSnapshot: b.digest,
              meta: { reason: "contested" },
            },
          },
        );

        const afterA = await store.get(ctx, a.id);
        const afterB = await store.get(ctx, b.id);
        const eventsA = await listEventsForMemory(ctx, a.id);
        const eventsB = await listEventsForMemory(ctx, b.id);

        expect({
          returnedFirstStatus: result.first.status,
          returnedFirstContestedWith: result.first.contestedWithId,
          returnedSecondStatus: result.second.status,
          returnedSecondContestedWith: result.second.contestedWithId,
          afterAStatus: afterA?.status,
          afterAContestedWith: afterA?.contestedWithId,
          afterBStatus: afterB?.status,
          afterBContestedWith: afterB?.contestedWithId,
          eventsAKinds: eventsA.map((e) => e.kind),
          eventsBKinds: eventsB.map((e) => e.kind),
        }).toEqual({
          returnedFirstStatus: "contested",
          returnedFirstContestedWith: b.id,
          returnedSecondStatus: "contested",
          returnedSecondContestedWith: a.id,
          afterAStatus: "contested",
          afterAContestedWith: b.id,
          afterBStatus: "contested",
          afterBContestedWith: a.id,
          eventsAKinds: ["updated"],
          eventsBKinds: ["updated"],
        });
      });

      it("markContestedPair は first.id === second.id を RangeError で落とし、何も書き込まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "mark-contested-same-id" }),
        );
        const event: NewMemoryEvent = {
          tenantId: "tenant-1",
          memoryId: a.id,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: a.digest,
          meta: {},
        };

        await expect(
          store.markContestedPair!(ctx, { id: a.id, event }, { id: a.id, event }),
        ).rejects.toThrow(RangeError);

        const after = await store.get(ctx, a.id);
        expect(after?.status).toBe("active");
        expect(after?.contestedWithId ?? null).toBeNull();
      });

      it.each(["superseded", "contested", "archived", "forgotten"] as const)(
        "markContestedPair は片方が status=%s だと対象にせず（MemoryStatusConflictError）、両側とも無傷のまま",
        async (status) => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: `mark-contested-status-active-${status}`,
            }),
          );
          // ADR 0140: status='contested' は contestedWithId 無しでは作れない。この歯の
          // 主題は markContestedPair の CAS（対象が active でない）であって contested の
          // 一対一ではないので、対向として使うだけの第三の companion を必要な場合にだけ
          // 用意する（a・b とは無関係——a・b 自体のペア構成をこの companion で乱さない）。
          const bContestedCompanion =
            status === "contested"
              ? await store.createMemory(
                  ctx,
                  buildNewMemoryFixture({
                    tenantId: "tenant-1",
                    contentHash: `mark-contested-status-other-${status}-companion`,
                  }),
                )
              : undefined;
          const b = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: `mark-contested-status-other-${status}`,
              status,
              contestedWithId: bContestedCompanion?.id,
            }),
          );
          const event = (memoryId: MemoryId): NewMemoryEvent => ({
            tenantId: "tenant-1",
            memoryId,
            kind: "updated",
            actor: { type: "system" },
            digestSnapshot: "digest",
            meta: {},
          });

          await expectRejectsWithStoreError(
            store.markContestedPair!(
              ctx,
              { id: a.id, event: event(a.id) },
              { id: b.id, event: event(b.id) },
            ),
            isMemoryStatusConflictError,
            "MemoryStatusConflictError",
          );

          const afterA = await store.get(ctx, a.id);
          const afterB = await store.get(ctx, b.id);
          expect(afterA?.status).toBe("active");
          expect(afterA?.contestedWithId ?? null).toBeNull();
          expect(afterB?.status).toBe(status);
          const eventsA = await listEventsForMemory(ctx, a.id);
          const eventsB = await listEventsForMemory(ctx, b.id);
          expect(eventsA).toHaveLength(0);
          expect(eventsB).toHaveLength(0);
        },
      );

      it("markContestedPair が CAS で投げる MemoryStatusConflictError の memoryId/expectedStatus/observedStatus は逐次の呼び出しに限った約束である（Issue #1412 コメント2）", async () => {
        // ⚠ 並行の下での正しさは検査しない（`MemoryStatusConflictError` の doc コメント
        // と同じ注意）。片方（b）だけを非 active にして、CAS を破った側の id が
        // 一意に決まる形にする。
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "mark-contested-fields-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "mark-contested-fields-b",
            status: "archived",
          }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });

        let caught: unknown;
        await store.markContestedPair!(
          ctx,
          { id: a.id, event: event(a.id) },
          { id: b.id, event: event(b.id) },
        ).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
        const conflict = caught as MemoryStatusConflictError;
        expect(conflict.memoryId).toBe(b.id);
        expect(conflict.expectedStatus).toBe("active");
        expect(conflict.observedStatus).toBe("archived");
      });

      it("markContestedPair は対象が存在しなければ「memory not found」を投げ、存在する側も無傷のまま", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "mark-contested-not-found" }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });

        await expect(
          store.markContestedPair!(
            ctx,
            { id: a.id, event: event(a.id) },
            { id: NONEXISTENT_MEMORY_ID, event: event(NONEXISTENT_MEMORY_ID) },
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        const afterA = await store.get(ctx, a.id);
        expect(afterA?.status).toBe("active");
        expect(afterA?.contestedWithId ?? null).toBeNull();
        expect(await listEventsForMemory(ctx, a.id)).toHaveLength(0);
      });

      it("markContestedPair は他テナントの Memory を対象にしない（memory not found）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const memoryA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "mark-contested-tenant-a" }),
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "mark-contested-tenant-b" }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-b",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });

        await expect(
          store.markContestedPair!(
            ctxB,
            { id: memoryA.id, event: event(memoryA.id) },
            { id: memoryB.id, event: event(memoryB.id) },
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        const afterA = await store.get(ctxA, memoryA.id);
        expect(afterA?.status).toBe("active"); // tenant-a 側は無傷
        expect(afterA?.contestedWithId ?? null).toBeNull();
      });
    } else {
      it("markContestedPair は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.markContestedPair).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // resolveContestedPair（Issue #197 / ADR 0150: markContestedPair の解決側、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsResolveContestedPair) {
      /**
       * `store.markContestedPair!` で実際に相互参照する `contested` の対を作る。
       * **この歯は `supportsMarkContestedPair` も同時に `true` であることを前提にする**
       * ——`resolveContestedPair` を実装する2つの adapter（testkit の in-memory・
       * postgres）は、どちらも `markContestedPair` を実装済みである。`contestedWithId` を
       * 作成後に書ける口は今日この2つしか無いため、この前提を外すと対の作り方が無くなる。
       */
      async function createContestedPair(
        store: MemoryStore,
        ctx: Ctx,
        aContentHash: string,
        bContentHash: string,
      ): Promise<{ a: MemoryId; b: MemoryId }> {
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: aContentHash }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: bContentHash }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: ctx.tenantId,
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: { reason: "contested" },
        });
        await store.markContestedPair!(
          ctx,
          { id: a.id, event: event(a.id) },
          { id: b.id, event: event(b.id) },
        );
        return { a: a.id, b: b.id };
      }

      function buildResolveEvent(
        ctx: Ctx,
        memoryId: MemoryId,
        kind: "updated" | "superseded",
      ): NewMemoryEvent {
        return {
          tenantId: ctx.tenantId,
          memoryId,
          kind,
          actor: { type: "system" },
          digestSnapshot: "digest",
          sizeBeforeBytes: null,
          meta: { reason: "contested_resolved" },
        };
      }

      it("resolveContestedPair(supersede) は勝者を active、敗者を superseded + supersededById にし、contestedWithId を両側とも null に戻し、両側に1件ずつイベントを積む", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { a, b } = await createContestedPair(
          store,
          ctx,
          "resolve-contested-supersede-a",
          "resolve-contested-supersede-b",
        );

        const result = await store.resolveContestedPair!(
          ctx,
          { id: a, status: "active", event: buildResolveEvent(ctx, a, "updated") },
          {
            id: b,
            status: "superseded",
            supersededById: a,
            event: buildResolveEvent(ctx, b, "superseded"),
          },
        );

        const afterA = await store.get(ctx, a);
        const afterB = await store.get(ctx, b);
        const eventsA = await listEventsForMemory(ctx, a);
        const eventsB = await listEventsForMemory(ctx, b);

        expect({
          returnedFirstStatus: result.first.status,
          returnedFirstContestedWith: result.first.contestedWithId,
          returnedSecondStatus: result.second.status,
          returnedSecondContestedWith: result.second.contestedWithId,
          returnedSecondSupersededBy: result.second.supersededById,
          afterAStatus: afterA?.status,
          afterAContestedWith: afterA?.contestedWithId,
          afterBStatus: afterB?.status,
          afterBContestedWith: afterB?.contestedWithId,
          afterBSupersededBy: afterB?.supersededById,
          eventsAKinds: eventsA.map((e) => e.kind),
          eventsBKinds: eventsB.map((e) => e.kind),
        }).toEqual({
          returnedFirstStatus: "active",
          returnedFirstContestedWith: null,
          returnedSecondStatus: "superseded",
          returnedSecondContestedWith: null,
          returnedSecondSupersededBy: a,
          afterAStatus: "active",
          afterAContestedWith: null,
          afterBStatus: "superseded",
          afterBContestedWith: null,
          afterBSupersededBy: a,
          // markContestedPair が積んだ 'updated' が既に1件あるので、resolve 後は2件。
          eventsAKinds: ["updated", "updated"],
          eventsBKinds: ["updated", "superseded"],
        });
      });

      it("resolveContestedPair(both_active) は両側とも active にし、contestedWithId を両側とも null に戻す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { a, b } = await createContestedPair(
          store,
          ctx,
          "resolve-contested-both-active-a",
          "resolve-contested-both-active-b",
        );

        const result = await store.resolveContestedPair!(
          ctx,
          { id: a, status: "active", event: buildResolveEvent(ctx, a, "updated") },
          { id: b, status: "active", event: buildResolveEvent(ctx, b, "updated") },
        );

        expect(result.first.status).toBe("active");
        expect(result.first.contestedWithId).toBeNull();
        expect(result.second.status).toBe("active");
        expect(result.second.contestedWithId).toBeNull();

        const afterA = await store.get(ctx, a);
        const afterB = await store.get(ctx, b);
        expect(afterA?.status).toBe("active");
        expect(afterA?.contestedWithId ?? null).toBeNull();
        expect(afterB?.status).toBe("active");
        expect(afterB?.contestedWithId ?? null).toBeNull();
      });

      it("resolveContestedPair は first.id === second.id を RangeError で落とし、何も書き込まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { a } = await createContestedPair(
          store,
          ctx,
          "resolve-contested-same-id-a",
          "resolve-contested-same-id-b",
        );
        const event = buildResolveEvent(ctx, a, "updated");

        await expect(
          store.resolveContestedPair!(
            ctx,
            { id: a, status: "active", event },
            { id: a, status: "active", event },
          ),
        ).rejects.toThrow(RangeError);

        const after = await store.get(ctx, a);
        expect(after?.status).toBe("contested");
      });

      it.each(["active", "superseded", "archived", "forgotten"] as const)(
        "resolveContestedPair は片方が status=%s（contested でない）だと MemoryStatusConflictError で弾かれ、両側とも無傷のまま",
        async (status) => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const { a, b } = await createContestedPair(
            store,
            ctx,
            `resolve-contested-status-a-${status}`,
            `resolve-contested-status-b-${status}`,
          );
          // b を対から外に出す（`updateStatus` は `contestedWithId` を書けないため、b は
          // `contestedWithId` が残ったままの status だけ動く——これは
          // `resolveContestedPair` の CAS 検査対象を作るためだけの下ごしらえであり、
          // その残留自体は本歯の主題ではない）。
          // ADR 0503: superseded は置き換えた側を伴う（この歯の関心事ではないので a を渡す）。
          await store.updateStatus(
            ctx,
            b,
            status,
            status === "superseded" ? { supersededById: a } : undefined,
          );

          await expectRejectsWithStoreError(
            store.resolveContestedPair!(
              ctx,
              { id: a, status: "active", event: buildResolveEvent(ctx, a, "updated") },
              { id: b, status: "active", event: buildResolveEvent(ctx, b, "updated") },
            ),
            isMemoryStatusConflictError,
            "MemoryStatusConflictError",
          );

          const afterA = await store.get(ctx, a);
          const afterB = await store.get(ctx, b);
          expect(afterA?.status).toBe("contested");
          expect(afterA?.contestedWithId).toBe(b);
          expect(afterB?.status).toBe(status);
        },
      );

      it("resolveContestedPair が CAS で投げる MemoryStatusConflictError の memoryId/expectedStatus/observedStatus は逐次の呼び出しに限った約束である（Issue #1412 コメント2）", async () => {
        // ⚠ 並行の下での正しさは検査しない。b だけを対から外に出し、CAS を破った側の
        // id が一意に決まる形にする（`it.each` の同じ下ごしらえと同じ理由）。
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { a, b } = await createContestedPair(
          store,
          ctx,
          "resolve-contested-fields-a",
          "resolve-contested-fields-b",
        );
        await store.updateStatus(ctx, b, "active");

        let caught: unknown;
        await store.resolveContestedPair!(
          ctx,
          { id: a, status: "active", event: buildResolveEvent(ctx, a, "updated") },
          { id: b, status: "active", event: buildResolveEvent(ctx, b, "updated") },
        ).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
        const conflict = caught as MemoryStatusConflictError;
        expect(conflict.memoryId).toBe(b);
        expect(conflict.expectedStatus).toBe("contested");
        expect(conflict.observedStatus).toBe("active");
      });

      it("resolveContestedPair は対象が存在しなければ「memory not found」を投げ、存在する側も無傷のまま", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const { a } = await createContestedPair(
          store,
          ctx,
          "resolve-contested-not-found-a",
          "resolve-contested-not-found-b",
        );

        await expect(
          store.resolveContestedPair!(
            ctx,
            { id: a, status: "active", event: buildResolveEvent(ctx, a, "updated") },
            {
              id: NONEXISTENT_MEMORY_ID,
              status: "active",
              event: buildResolveEvent(ctx, NONEXISTENT_MEMORY_ID, "updated"),
            },
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        const afterA = await store.get(ctx, a);
        expect(afterA?.status).toBe("contested");
        expect(afterA?.contestedWithId).not.toBeNull();
      });

      it("resolveContestedPair は他テナントの Memory を対象にしない（memory not found）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const { a: memoryAId, b: memoryAPartnerId } = await createContestedPair(
          store,
          ctxA,
          "resolve-contested-tenant-a-1",
          "resolve-contested-tenant-a-2",
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "resolve-contested-tenant-b",
          }),
        );

        await expect(
          store.resolveContestedPair!(
            ctxB,
            {
              id: memoryAId,
              status: "active",
              event: buildResolveEvent(ctxB, memoryAId, "updated"),
            },
            {
              id: memoryB.id,
              status: "active",
              event: buildResolveEvent(ctxB, memoryB.id, "updated"),
            },
          ),
        ).rejects.toThrow(NOT_FOUND_ERROR_MESSAGE);

        const afterA = await store.get(ctxA, memoryAId);
        expect(afterA?.status).toBe("contested"); // tenant-a 側は無傷
        expect(afterA?.contestedWithId).toBe(memoryAPartnerId);
      });
    } else {
      it("resolveContestedPair は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.resolveContestedPair).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // resolveOrphanedContested（Issue #825、ADR 0150 追記、任意メソッド）。
    //
    // Issue #1412 コメント1（Issue #1238 棚卸し、ADR 0373）: この口には conformance の
    // 歯が1本も無かった。ここで固定するのは CAS 違反（survivor が呼び出し時点で
    // `status !== 'contested'`、または `contestedWithId` が渡された値と食い違う）で
    // {@link MemoryStatusConflictError}（`expectedStatus: 'contested'`）を投げ、行が
    // 無傷のまま残ることだけである——正常系・原子性等の他の契約は、この PR の
    // 切り出しに入っていない。
    // -------------------------------------------------------------------

    if (supportsResolveOrphanedContested === true) {
      it("resolveOrphanedContested は survivor が contested でなければ MemoryStatusConflictError（expectedStatus: 'contested'）を投げ、無傷のまま（Issue #1412 コメント1）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "orphan-contested-not-contested-a",
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "orphan-contested-not-contested-b",
          }),
        );
        const event: NewMemoryEvent = {
          tenantId: "tenant-1",
          memoryId: a.id,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        };

        let caught: unknown;
        await store.resolveOrphanedContested!(ctx, {
          id: a.id,
          contestedWithId: b.id,
          event,
        }).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
        const conflict = caught as MemoryStatusConflictError;
        expect(conflict.memoryId).toBe(a.id);
        expect(conflict.expectedStatus).toBe("contested");
        expect(conflict.observedStatus).toBe("active");

        const after = await store.get(ctx, a.id);
        expect(after?.status).toBe("active");
      });

      it("resolveOrphanedContested は contestedWithId が実際の対向と食い違うと MemoryStatusConflictError（expectedStatus: 'contested'）を投げ、無傷のまま（Issue #1412 コメント1）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "orphan-contested-mismatch-a",
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "orphan-contested-mismatch-b",
          }),
        );
        const decoy = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "orphan-contested-mismatch-decoy",
          }),
        );
        const pairEvent = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await store.markContestedPair!(
          ctx,
          { id: a.id, event: pairEvent(a.id) },
          { id: b.id, event: pairEvent(b.id) },
        );

        let caught: unknown;
        await store.resolveOrphanedContested!(ctx, {
          id: a.id,
          contestedWithId: decoy.id,
          event: pairEvent(a.id),
        }).catch((error: unknown) => {
          caught = error;
        });

        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");
        const conflict = caught as MemoryStatusConflictError;
        expect(conflict.memoryId).toBe(a.id);
        expect(conflict.expectedStatus).toBe("contested");
        expect(conflict.observedStatus).toBe("contested"); // a 自身は contested のまま — 破れたのは contestedWithId の一致

        const after = await store.get(ctx, a.id);
        expect(after?.status).toBe("contested");
        expect(after?.contestedWithId).toBe(b.id);
      });
    } else if (supportsResolveOrphanedContested === false) {
      it("resolveOrphanedContested は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.resolveOrphanedContested).toBeUndefined();
      });
    } else {
      // `supportsResolveOrphanedContested` を省略した adapter。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates` の同じ分岐を参照。
      it(`⚠ 未検査: supportsResolveOrphanedContested が指定されていない — adapter "${name}" に対して resolveOrphanedContested の歯は検査していない`, () => {
        expect(supportsResolveOrphanedContested).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // createMemoriesWithOutboxAndEvents（ADR 0410、穴 D-3、任意メソッド）。
    // 抽出の全候補の Memory と `created` を1トランザクションで書く。固定するのは次の2つ:
    // - 候補の途中で1件が保存できなくても、ほかの候補と `created`（落とした候補の情報付き）が揃う。
    // - `created` の書き込みが失敗したら、Memory も outbox も残らない。
    // -------------------------------------------------------------------

    if (supportsCreateMemoriesWithOutboxAndEvents === true) {
      const createdEventFor = (
        ctx: Ctx,
        memory: Memory,
        dropped: ReadonlyArray<{ index: number; error: unknown }>,
        at: Date = new Date("2026-01-02T00:00:00.000Z"),
      ): NewMemoryEvent => ({
        tenantId: ctx.tenantId,
        memoryId: memory.id,
        kind: "created",
        at,
        actor: { type: "system" },
        digestSnapshot: memory.digest,
        sizeBeforeBytes: null,
        meta: { reason: "extracted", droppedIndexes: dropped.map((d) => d.index) },
      });

      it("createMemoriesWithOutboxAndEvents は、候補の途中で1件が保存できなくても、ほかの候補と created（落とした候補の情報付き）が揃い、再送では created を積まない（ADR 0410）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const candidate = (contentHash: string, content: string) => ({
          input: buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash,
            content,
          }),
          jobKinds: ["embed" as const],
        });
        // 🔴 保存できない候補を**真ん中**に置く——先頭や末尾では、途中の失敗で後ろの候補が巻き込まれる実装
        // （Postgres で SAVEPOINT が無く、失敗後のトランザクションが aborted のまま続く形）を見逃す。
        const news = [
          candidate("created-batch-a", "一件目の事実"),
          candidate("created-batch-b", "二件目\u0000"),
          candidate("created-batch-c", "三件目の事実"),
        ];
        const now = new Date("2026-01-01T00:00:00.000Z");

        const first = await store.createMemoriesWithOutboxAndEvents!(
          ctx,
          news,
          (memory, dropped) => createdEventFor(ctx, memory, dropped),
          { now },
        );
        expect(first.written.map((w) => w.index)).toEqual([0, 2]);
        expect(first.written.map((w) => w.created)).toEqual([true, true]);
        expect(first.written.map((w) => w.memory.contentHash)).toEqual([
          "created-batch-a",
          "created-batch-c",
        ]);
        expect(first.dropped.map((d) => d.index)).toEqual([1]);
        expect(first.dropped[0]!.error).toBeInstanceOf(Error);
        expect(first.written.every((w) => w.jobs.length === 1 && w.jobs[0]!.kind === "embed")).toBe(
          true,
        );

        // 書けた候補ごとに created が1件、落とした候補（index 1）が meta に残っている。
        const stored = await store.listBySourceObservation(ctx, observation.id, "v1");
        expect(stored.map((m) => m.contentHash).sort()).toEqual([
          "created-batch-a",
          "created-batch-c",
        ]);
        for (const { memory } of first.written) {
          const created = (await listEventsForMemory(ctx, memory.id)).filter(
            (e) => e.kind === "created",
          );
          expect(created).toHaveLength(1);
          expect(created[0]!.meta).toMatchObject({ reason: "extracted", droppedIndexes: [1] });
        }

        // 冪等な再送: 同じ候補は created: false で、created を積み足さない。保存できない候補は今回も落ちる。
        const resent = await store.createMemoriesWithOutboxAndEvents!(
          ctx,
          news,
          (memory, dropped) => createdEventFor(ctx, memory, dropped),
          { now },
        );
        expect(resent.written.map((w) => [w.index, w.created])).toEqual([
          [0, false],
          [2, false],
        ]);
        expect(resent.written.map((w) => w.memory.id)).toEqual(
          first.written.map((w) => w.memory.id),
        );
        expect(resent.dropped.map((d) => d.index)).toEqual([1]);
        for (const { memory } of first.written) {
          const created = (await listEventsForMemory(ctx, memory.id)).filter(
            (e) => e.kind === "created",
          );
          expect(created).toHaveLength(1);
        }

        // 全候補が保存できないなら、最初の例外を投げて何も書かない。
        const otherObservation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1", externalId: "created-batch-all-bad" }),
        );
        const bad = (contentHash: string) => ({
          input: buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: otherObservation.id,
            extractorVersion: "v1",
            contentHash,
            content: "壊れた\u0000本文",
          }),
          jobKinds: ["embed" as const],
        });
        await expect(
          store.createMemoriesWithOutboxAndEvents!(
            ctx,
            [bad("created-batch-bad-1"), bad("created-batch-bad-2")],
            (memory, dropped) => createdEventFor(ctx, memory, dropped),
            { now },
          ),
        ).rejects.toBeInstanceOf(Error);
        expect(await store.listBySourceObservation(ctx, otherObservation.id, "v1")).toHaveLength(0);
      });

      it("createMemoriesWithOutboxAndEvents は、created の書き込みが失敗したら Memory も outbox も残さない（ADR 0410）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const news = ["created-fail-a", "created-fail-b", "created-fail-c"].map((contentHash) => ({
          input: buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash,
          }),
          jobKinds: ["embed" as const],
        }));
        const now = new Date("2026-01-01T00:00:00.000Z");

        // 🔴 失敗させるのは**最後の** created だけ——先の2件の created は書けたあとに落ちる。
        // Memory だけでなく、書けたはずの created も含めて全部巻き戻ることを、この順で見る。
        // `at` が Invalid Date のイベントは、Postgres では memory_events への INSERT が、fixture では
        // イベントの検査が拒む（どちらも `EventStore.append` と同じ拒み方）。
        await expect(
          store.createMemoriesWithOutboxAndEvents!(
            ctx,
            news,
            (memory, dropped) =>
              createdEventFor(
                ctx,
                memory,
                dropped,
                memory.contentHash === "created-fail-c" ? new Date(Number.NaN) : undefined,
              ),
            { now },
          ),
        ).rejects.toBeInstanceOf(Error);

        expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
        // outbox の embed ジョブも残らない。
        expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);

        // 巻き戻ったあと、同じ候補を書き直せる（冪等キーが残って created: false になったりしない）。
        const retry = await store.createMemoriesWithOutboxAndEvents!(
          ctx,
          news,
          (memory, dropped) => createdEventFor(ctx, memory, dropped),
          { now },
        );
        expect(retry.written.map((w) => w.created)).toEqual([true, true, true]);
        expect(retry.dropped).toEqual([]);
      });
    } else if (supportsCreateMemoriesWithOutboxAndEvents === false) {
      it("createMemoriesWithOutboxAndEvents は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.createMemoriesWithOutboxAndEvents).toBeUndefined();
      });
    } else {
      // 省略した adapter。`it.skip` にしない理由は `supportsResolveOrphanedContested` の同じ分岐を参照。
      it(`⚠ 未検査: supportsCreateMemoriesWithOutboxAndEvents が指定されていない — adapter "${name}" に対して createMemoriesWithOutboxAndEvents の歯は検査していない`, () => {
        expect(supportsCreateMemoriesWithOutboxAndEvents).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // supersedeWithNewMemories の opts.buildCreatedEvent / createdEventsWritten（ADR 0416、穴 D-3 の続き）。
    // reextract・consolidate の新しい Memory の created を、news と同じトランザクションで積む。固定するのは:
    // - created: true の news ごとに created が1件（created: false には積まない）・名乗り（createdEventsWritten: true）。
    // - created の書き込みが失敗したら news も supersede も outbox も残らない。
    // -------------------------------------------------------------------

    if (supportsSupersedeCreatedEvents === true && supportsSupersedeWithNewMemories) {
      const supersedeCreatedEventFor = (
        ctx: Ctx,
        memory: Memory,
        index: number,
        at: Date = new Date("2026-01-02T00:00:00.000Z"),
      ): NewMemoryEvent => ({
        tenantId: ctx.tenantId,
        memoryId: memory.id,
        kind: "created",
        at,
        actor: { type: "system" },
        digestSnapshot: memory.digest,
        sizeBeforeBytes: null,
        meta: { reason: "conformance-supersede-created", index },
      });
      const createdEventsOf = async (ctx: Ctx, memoryId: MemoryId) =>
        (await listEventsForMemory(ctx, memoryId)).filter((e) => e.kind === "created");

      it("supersedeWithNewMemories は buildCreatedEvent を渡すと、created: true の news ごとに created を同じトランザクションで積み、createdEventsWritten: true で名乗る。created: false（再送）には積まない（ADR 0416）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "supersede-created-target" }),
        );
        const news = ["supersede-created-a", "supersede-created-b", "supersede-created-c"].map(
          (contentHash) => ({
            input: buildNewMemoryFixture({
              tenantId: "tenant-1",
              sourceObservationId: observation.id,
              extractorVersion: "v1",
              contentHash,
            }),
            jobKinds: ["embed" as const],
          }),
        );
        const seen: number[] = [];
        const result = await store.supersedeWithNewMemories!(
          ctx,
          news,
          [
            {
              id: target.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, target.id, target.digest),
            },
          ],
          {
            buildCreatedEvent: (memory, index) => {
              seen.push(index);
              return supersedeCreatedEventFor(ctx, memory, index);
            },
          },
        );
        // 🔴 名乗り: runtime はこれが true のときだけ別の EventStore.append を省く。
        expect(result.createdEventsWritten).toBe(true);
        expect(result.created.map((c) => c.created)).toEqual([true, true, true]);
        expect(seen.sort()).toEqual([0, 1, 2]);
        for (const [index, entry] of result.created.entries()) {
          const events = await createdEventsOf(ctx, entry.memory.id);
          expect(events).toHaveLength(1);
          expect(events[0]!.meta).toMatchObject({ index });
        }
        expect((await store.get(ctx, target.id))?.status).toBe("superseded");
        const supersededEvents = (await listEventsForMemory(ctx, target.id)).filter(
          (e) => e.kind === "superseded",
        );
        expect(supersededEvents).toHaveLength(1);

        // 冪等な再送: 同じ news は created: false で、created を積み足さない。名乗りは付く（渡したので）。
        const other = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "supersede-created-target-2",
          }),
        );
        const resentSeen: number[] = [];
        const resent = await store.supersedeWithNewMemories!(
          ctx,
          news,
          [
            {
              id: other.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, other.id, other.digest),
            },
          ],
          {
            buildCreatedEvent: (memory, index) => {
              resentSeen.push(index);
              return supersedeCreatedEventFor(ctx, memory, index);
            },
          },
        );
        expect(resent.created.map((c) => c.created)).toEqual([false, false, false]);
        expect(resentSeen).toEqual([]);
        for (const entry of result.created) {
          expect(await createdEventsOf(ctx, entry.memory.id)).toHaveLength(1);
        }
      });

      it("supersedeWithNewMemories は buildCreatedEvent を渡さなければ created を積まず、名乗らない（今日どおり。ADR 0416）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "supersede-nocreated-target",
          }),
        );
        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "supersede-nocreated-new",
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: target.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, target.id, target.digest),
            },
          ],
        );
        expect(result.createdEventsWritten).toBeUndefined();
        expect(await createdEventsOf(ctx, result.created[0]!.memory.id)).toHaveLength(0);
      });

      it("supersedeWithNewMemories は、created の書き込みが失敗したら news も supersede も outbox も残さない（ADR 0416）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: "tenant-1" }),
        );
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "supersede-fail-target" }),
        );
        const news = ["supersede-fail-a", "supersede-fail-b"].map((contentHash) => ({
          input: buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash,
          }),
          jobKinds: ["embed" as const],
        }));
        const supersede = [
          {
            id: target.id,
            supersededByIndex: 0,
            expectedStatus: "active" as const,
            event: buildSupersedeEvent(ctx, target.id, target.digest),
          },
        ];

        // 🔴 失敗させるのは**最後の** created だけ。先の created・news・supersede が書けたあとに落ちても、
        // 全部巻き戻ることを見る。`at` が Invalid Date のイベントは Postgres では memory_events への INSERT が、
        // fixture ではイベントの検査が拒む（どちらも EventStore.append と同じ拒み方）。
        await expect(
          store.supersedeWithNewMemories!(ctx, news, supersede, {
            buildCreatedEvent: (memory, index) =>
              supersedeCreatedEventFor(
                ctx,
                memory,
                index,
                index === 1 ? new Date(Number.NaN) : undefined,
              ),
          }),
        ).rejects.toBeInstanceOf(Error);

        expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);
        const stillTarget = await store.get(ctx, target.id);
        expect(stillTarget?.status).toBe("active");
        expect(stillTarget?.supersededById).toBeNull();
        expect(
          (await listEventsForMemory(ctx, target.id)).filter((e) => e.kind === "superseded"),
        ).toHaveLength(0);
        expect(await claimEmbedJobs(ctx, new Date("2030-01-01T00:00:00.000Z"))).toEqual([]);

        // 巻き戻ったあと、同じ呼び出しを書き直せる。
        const retry = await store.supersedeWithNewMemories!(ctx, news, supersede, {
          buildCreatedEvent: (memory, index) => supersedeCreatedEventFor(ctx, memory, index),
        });
        expect(retry.created.map((c) => c.created)).toEqual([true, true]);
        expect(retry.createdEventsWritten).toBe(true);
      });
    } else if (supportsSupersedeCreatedEvents === false && supportsSupersedeWithNewMemories) {
      it("supersedeWithNewMemories は buildCreatedEvent を渡されても名乗らず、created を積まない（この adapter は引数を知らない。runtime が別の文で積む。ADR 0416）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const target = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "supersede-ignored-target" }),
        );
        const result = await store.supersedeWithNewMemories!(
          ctx,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "supersede-ignored-new",
              }),
              jobKinds: [],
            },
          ],
          [
            {
              id: target.id,
              supersededByIndex: 0,
              expectedStatus: "active",
              event: buildSupersedeEvent(ctx, target.id, target.digest),
            },
          ],
          {
            buildCreatedEvent: (memory) => ({
              tenantId: ctx.tenantId,
              memoryId: memory.id,
              kind: "created",
              at: new Date("2026-01-02T00:00:00.000Z"),
              actor: { type: "system" },
              digestSnapshot: memory.digest,
              sizeBeforeBytes: null,
              meta: { reason: "conformance-supersede-created" },
            }),
          },
        );
        expect(result.createdEventsWritten).toBeUndefined();
        expect(
          (await listEventsForMemory(ctx, result.created[0]!.memory.id)).filter(
            (e) => e.kind === "created",
          ),
        ).toHaveLength(0);
      });
    } else if (supportsSupersedeCreatedEvents === undefined) {
      // 省略した adapter。`it.skip` にしない理由は `supportsResolveOrphanedContested` の同じ分岐を参照。
      it(`⚠ 未検査: supportsSupersedeCreatedEvents が指定されていない — adapter "${name}" に対して supersedeWithNewMemories の buildCreatedEvent の歯は検査していない`, () => {
        expect(supportsSupersedeCreatedEvents).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // markContestedGroup / resolveContestedGroup（Issue #207/#933 PR2、任意メソッド、
    // ADR 0381）。
    // -------------------------------------------------------------------

    if (supportsMarkContestedGroup === true) {
      it("3件の active な Memory を渡すと、全員 contested になり、contestedWithId は付かない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memories = await Promise.all(
          ["group-fresh-a", "group-fresh-b", "group-fresh-c"].map((contentHash) =>
            store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1", contentHash })),
          ),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: { reason: "contested" },
        });

        const result = await store.markContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, event: event(m.id) })),
        );
        expect(result.members.map((m) => m.status)).toEqual([
          "contested",
          "contested",
          "contested",
        ]);
        expect(result.members.map((m) => m.contestedWithId ?? null)).toEqual([null, null, null]);
        expect(result.events).toHaveLength(3);

        for (const m of memories) {
          const after = await store.get(ctx, m.id);
          expect(after?.status).toBe("contested");
          expect(after?.contestedWithId ?? null).toBeNull();
        }
      });

      it("有効期間が重ならない組には memory_relations の行を張らない（ADR 0381 決定1）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // a: 2020-2021, b: 2022-2023（a と重ならない）, c: 2020.5-2022.5（両方と重なる）
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-overlap-a",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00Z"),
            validUntil: new Date("2021-01-01T00:00:00Z"),
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-overlap-b",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2022-01-01T00:00:00Z"),
            validUntil: new Date("2023-01-01T00:00:00Z"),
          }),
        );
        const c = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-overlap-c",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-07-01T00:00:00Z"),
            validUntil: new Date("2022-07-01T00:00:00Z"),
          }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: { reason: "contested" },
        });

        await store.markContestedGroup!(ctx, [
          { id: a.id, event: event(a.id) },
          { id: b.id, event: event(b.id) },
          { id: c.id, event: event(c.id) },
        ]);

        if (listRelationsForMemory) {
          const fromA = (await listRelationsForMemory(ctx, a.id)).map((r) => r.memoryId);
          const fromB = (await listRelationsForMemory(ctx, b.id)).map((r) => r.memoryId);
          const fromC = (await listRelationsForMemory(ctx, c.id)).map((r) => r.memoryId);
          // a・b は重ならない——互いを指す行は無い。c はどちらとも重なる。
          expect(fromA.sort()).toEqual([c.id]);
          expect(fromB.sort()).toEqual([c.id]);
          expect(fromC.sort()).toEqual([a.id, b.id].sort());
        }
      });

      it("境目でちょうど接する組（後者の validFrom が前者の validUntil と一致）には行を張らない——半開区間 [validFrom, validUntil) は境目を含まない（2026-09-30 の直し、ADR 0381）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // a: [2020-01-01, 2021-01-01), b: [2021-01-01, 2022-01-01)——validUntil_a === validFrom_b。
        // c は a・b の両方と重なる橋渡し役（3件とも群には入るが、a-b 間にだけ行が無いことを見る）。
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-boundary-a",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-01-01T00:00:00.000Z"),
            validUntil: new Date("2021-01-01T00:00:00.000Z"),
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-boundary-b",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2021-01-01T00:00:00.000Z"),
            validUntil: new Date("2022-01-01T00:00:00.000Z"),
          }),
        );
        const c = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "group-boundary-c",
            claimKey: { subject: "user", predicate: "address" },
            validFrom: new Date("2020-06-01T00:00:00.000Z"),
            validUntil: new Date("2021-06-01T00:00:00.000Z"),
          }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });

        await store.markContestedGroup!(ctx, [
          { id: a.id, event: event(a.id) },
          { id: b.id, event: event(b.id) },
          { id: c.id, event: event(c.id) },
        ]);

        if (listRelationsForMemory) {
          const fromA = (await listRelationsForMemory(ctx, a.id)).map((r) => r.memoryId);
          const fromB = (await listRelationsForMemory(ctx, b.id)).map((r) => r.memoryId);
          // a・b はちょうど境目で接するだけ——重ならない。c とはどちらも重なる。
          expect(fromA.sort()).toEqual([c.id]);
          expect(fromB.sort()).toEqual([c.id]);
        }
      });

      it("穴A: 既存の対（A・B）を吸収して群を作れる——A・Bの対は壊れ、3件とも contested のまま残る", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-holeA-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-holeA-b" }),
        );
        const c = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-holeA-c" }),
        );
        const pairEvent = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await store.markContestedPair!(
          ctx,
          { id: a.id, event: pairEvent(a.id) },
          { id: b.id, event: pairEvent(b.id) },
        );

        const result = await store.markContestedGroup!(ctx, [
          { id: a.id, event: pairEvent(a.id) },
          { id: b.id, event: pairEvent(b.id) },
          { id: c.id, event: pairEvent(c.id) },
        ]);
        expect(result.members.map((m) => m.status)).toEqual([
          "contested",
          "contested",
          "contested",
        ]);
        expect(result.members.map((m) => m.contestedWithId ?? null)).toEqual([null, null, null]);

        const afterA = await store.get(ctx, a.id);
        const afterB = await store.get(ctx, b.id);
        expect(afterA?.contestedWithId ?? null).toBeNull();
        expect(afterB?.contestedWithId ?? null).toBeNull();
      });

      it("members.length < 3 は RangeError（書き込み前）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-too-few-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-too-few-b" }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await expect(
          store.markContestedGroup!(ctx, [
            { id: a.id, event: event(a.id) },
            { id: b.id, event: event(b.id) },
          ]),
        ).rejects.toThrow(RangeError);
      });

      it("重複した id は RangeError（書き込み前）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-dup-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-dup-b" }),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await expect(
          store.markContestedGroup!(ctx, [
            { id: a.id, event: event(a.id) },
            { id: b.id, event: event(b.id) },
            { id: a.id, event: event(a.id) },
          ]),
        ).rejects.toThrow(RangeError);
      });

      it("CAS 違反（1件が active でも吸収可能な contested でもない）は MemoryStatusConflictError を投げ、どの行も書き換えない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-cas-a" }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-cas-b" }),
        );
        const archived = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "group-cas-archived" }),
        );
        await store.updateStatus(ctx, archived.id, "archived");
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });

        let caught: unknown;
        await store.markContestedGroup!(ctx, [
          { id: a.id, event: event(a.id) },
          { id: b.id, event: event(b.id) },
          { id: archived.id, event: event(archived.id) },
        ]).catch((error: unknown) => {
          caught = error;
        });
        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");

        const afterA = await store.get(ctx, a.id);
        const afterB = await store.get(ctx, b.id);
        expect(afterA?.status).toBe("active");
        expect(afterB?.status).toBe("active");
      });
    } else if (supportsMarkContestedGroup === false) {
      it("markContestedGroup は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.markContestedGroup).toBeUndefined();
      });
    } else {
      it(`⚠ 未検査: supportsMarkContestedGroup が指定されていない — adapter "${name}" に対して markContestedGroup の歯は検査していない`, () => {
        expect(supportsMarkContestedGroup).toBeUndefined();
      });
    }

    if (supportsMarkContestedGroup === true && supportsResolveContestedGroup === true) {
      it("resolveContestedGroup（both_active）: 全員 active に戻り、CAS 違反は MemoryStatusConflictError", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memories = await Promise.all(
          ["group-resolve-both-a", "group-resolve-both-b", "group-resolve-both-c"].map(
            (contentHash) =>
              store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1", contentHash })),
          ),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await store.markContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, event: event(m.id) })),
        );

        const result = await store.resolveContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, status: "active" as const, event: event(m.id) })),
        );
        expect(result.members.map((m) => m.status)).toEqual(["active", "active", "active"]);
        expect(result.members.map((m) => m.contestedWithId ?? null)).toEqual([null, null, null]);

        if (listRelationsForMemory) {
          // ADR 0381 決定3: both_active で関係の行も消える。
          for (const m of memories) {
            expect(await listRelationsForMemory(ctx, m.id)).toEqual([]);
          }
        }

        // 決着後に CAS 違反（もう contested ではない）を試すと MemoryStatusConflictError。
        let caught: unknown;
        await store.resolveContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, status: "active" as const, event: event(m.id) })),
        ).catch((error: unknown) => {
          caught = error;
        });
        expectStoreError(caught, isMemoryStatusConflictError, "MemoryStatusConflictError");

        // 「一度解消したら再び争わせない」印は無い——同じ3件へもう一度 markContestedGroup を
        // 呼べる（後から同じ claim key の新しい記憶が来て一致すれば、また群になりうる）。
        const regrouped = await store.markContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, event: event(m.id) })),
        );
        expect(regrouped.members.map((m) => m.status)).toEqual([
          "contested",
          "contested",
          "contested",
        ]);
      });

      it("resolveContestedGroup（supersede）: 勝者だけ active、他は superseded", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memories = await Promise.all(
          [
            "group-resolve-supersede-a",
            "group-resolve-supersede-b",
            "group-resolve-supersede-c",
          ].map((contentHash) =>
            store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1", contentHash })),
          ),
        );
        const [winner, loser1, loser2] = memories;
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await store.markContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, event: event(m.id) })),
        );

        const result = await store.resolveContestedGroup!(ctx, [
          { id: winner!.id, status: "active", event: event(winner!.id) },
          {
            id: loser1!.id,
            status: "superseded",
            supersededById: winner!.id,
            event: event(loser1!.id),
          },
          {
            id: loser2!.id,
            status: "superseded",
            supersededById: winner!.id,
            event: event(loser2!.id),
          },
        ]);
        expect(result.members.map((m) => m.status)).toEqual(["active", "superseded", "superseded"]);
      });

      it("resolveContestedGroup: 群の一部だけを渡すと ContestedGroupMembershipMismatchError で何も書かない（2026-09-30 の直し、ADR 0381）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        // 4件の群を作り、3件（>= 3 の下限は満たす）だけを渡して「部分解消」を試す
        // ——4件目がまだ contested のまま群に残っている。
        const memories = await Promise.all(
          [
            "group-partial-resolve-a",
            "group-partial-resolve-b",
            "group-partial-resolve-c",
            "group-partial-resolve-d",
          ].map((contentHash) =>
            store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1", contentHash })),
          ),
        );
        const event = (memoryId: MemoryId): NewMemoryEvent => ({
          tenantId: "tenant-1",
          memoryId,
          kind: "updated",
          actor: { type: "system" },
          digestSnapshot: "digest",
          meta: {},
        });
        await store.markContestedGroup!(
          ctx,
          memories.map((m) => ({ id: m.id, event: event(m.id) })),
        );

        let caught: unknown;
        await store.resolveContestedGroup!(ctx, [
          { id: memories[0]!.id, status: "active", event: event(memories[0]!.id) },
          { id: memories[1]!.id, status: "active", event: event(memories[1]!.id) },
          { id: memories[2]!.id, status: "active", event: event(memories[2]!.id) },
        ]).catch((error: unknown) => {
          caught = error;
        });
        // 2026-09-30 のさらなる直し（ADR 0381 §7 解消）: MemoryStatusConflictError の
        // 再利用をやめ、専用のエラー型（ContestedGroupMembershipMismatchError）を
        // 投げるようになった——エラーの型まで縛る。
        expectStoreError(
          caught,
          isContestedGroupMembershipMismatchError,
          "ContestedGroupMembershipMismatchError",
        );
        expect((caught as ContestedGroupMembershipMismatchError).missingMemberId).toBe(
          memories[3]!.id,
        );

        // 何も書き換えていない——4件とも contested のまま。
        for (const m of memories) {
          const after = await store.get(ctx, m.id);
          expect(after?.status).toBe("contested");
        }
      });
    } else if (supportsResolveContestedGroup === false) {
      it("resolveContestedGroup は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.resolveContestedGroup).toBeUndefined();
      });
    } else if (supportsResolveContestedGroup === undefined) {
      it(`⚠ 未検査: supportsResolveContestedGroup が指定されていない — adapter "${name}" に対して resolveContestedGroup の歯は検査していない`, () => {
        expect(supportsResolveContestedGroup).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // 明示的な復帰（archived → active。Issue #195、ADR 0122）
    //
    // 🔴 `restoreArchived` は `MemoryStore` の新しい任意メソッドではない
    // （`Runtime.restoreArchived` の doc コメント参照）——`archived` → `active` への
    // compare-and-swap は既存の必須メソッド `updateStatusWithEvent`（ADR 0031）で
    // 表現できるため、ここでは `supportsArchiveDecayed` のような分岐を持たない。
    // **この歯は両方の adapter（postgres・in-memory）で常に走る**——`archiveDecayed`
    // を経由せず、`buildNewMemoryFixture({ status: 'archived' })` で直接 archived な
    // Memory を用意し、`updateStatusWithEvent` に新しい event kind `'restored'`
    // （ADR 0122 が `MemoryEventKind` へ足した値）を渡せることそのものを検査する
    // ——DB 側の CHECK 制約（`migrations/0011_memory_events_kind_restored.sql`）が
    // 実際にこの値を受け付けることを postgres 側で確認する場でもある。
    // -------------------------------------------------------------------

    function buildRestoredEvent(ctx: Ctx, memoryId: MemoryId, digest: string): NewMemoryEvent {
      return {
        tenantId: ctx.tenantId,
        memoryId,
        kind: "restored",
        actor: { type: "system" },
        digestSnapshot: digest,
        sizeBeforeBytes: null,
        meta: {},
      };
    }

    it("updateStatusWithEvent は kind='restored' で archived な Memory を active へ戻せる（往復の店側半分）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "archived" }),
      );
      expect(memory.status).toBe("archived");

      const { memory: restored, event } = await store.updateStatusWithEvent(
        ctx,
        memory.id,
        "active",
        { expectedStatus: "archived" },
        buildRestoredEvent(ctx, memory.id, memory.digest),
      );

      expect(restored.status).toBe("active");
      expect(event.kind).toBe("restored");
      expect(event.memoryId).toBe(memory.id);

      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("restored");

      const reread = await store.get(ctx, memory.id);
      expect(reread?.status).toBe("active");
    });

    it("kind='restored' の compare-and-swap は archived 以外を対象にできない（active に戻っている行を二重に戻さない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "active" }),
      );

      await expectRejectsWithStoreError(
        store.updateStatusWithEvent(
          ctx,
          memory.id,
          "active",
          { expectedStatus: "archived" },
          buildRestoredEvent(ctx, memory.id, memory.digest),
        ),
        isMemoryStatusConflictError,
        "MemoryStatusConflictError",
      );

      const events = await listEventsForMemory(ctx, memory.id);
      expect(events).toEqual([]);
    });

    // -------------------------------------------------------------------
    // restoreSupersededBy（superseded → active。本 PR、任意メソッド）
    //
    // `updateStatusWithEvent` に収まった `restoreArchived` とは違い、この操作は
    // (1) 「置き換えた側の id」から群を選ぶ範囲走査であり、(2) `superseded_by_id` を
    // `NULL` へ戻す経路が `updateStatusWithEvent` に無いため、新しい任意メソッドが要る
    // （`MemoryStore.restoreSupersededBy` の doc コメント参照）。
    // -------------------------------------------------------------------

    if (supportsRestoreSupersededBy) {
      it("restoreSupersededBy は status='superseded' かつ superseded_by_id が一致する行だけを active に戻し、superseded_by_id を null にし、unsuperseded イベントを積む", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "restore-superseded-anchor" }),
        );
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-a",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-b",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        const now = new Date("2026-06-01T00:00:00.000Z");

        const result = await store.restoreSupersededBy!(ctx, anchor.id, { at: now });

        expect(new Set(result.restored.map((m) => m.id))).toEqual(new Set([a.id, b.id]));
        for (const memory of result.restored) {
          expect(memory.status).toBe("active");
          expect(memory.supersededById).toBeNull();
        }

        const aAfter = await store.get(ctx, a.id);
        const bAfter = await store.get(ctx, b.id);
        expect(aAfter?.status).toBe("active");
        expect(aAfter?.supersededById).toBeNull();
        expect(bAfter?.status).toBe("active");
        expect(bAfter?.supersededById).toBeNull();

        const aEvents = await listEventsForMemory(ctx, a.id);
        expect(aEvents.map((e) => e.kind)).toEqual(["unsuperseded"]);
        expect(aEvents[0]?.meta).toEqual({ reason: "unsuperseded", supersededById: anchor.id });
        const bEvents = await listEventsForMemory(ctx, b.id);
        expect(bEvents.map((e) => e.kind)).toEqual(["unsuperseded"]);

        // 置き換えた側（anchor）は一切触られない。
        const anchorAfter = await store.get(ctx, anchor.id);
        expect(anchorAfter?.status).toBe("active");
        expect(await listEventsForMemory(ctx, anchor.id)).toEqual([]);
      });

      it("restoreSupersededBy に reason を渡すと meta.reason に入る", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-reason-anchor",
          }),
        );
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-reason-target",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );

        await store.restoreSupersededBy!(ctx, anchor.id, {
          at: new Date("2026-06-01T00:00:00.000Z"),
          reason: "問い合わせで必要になった",
        });

        const [event] = await listEventsForMemory(ctx, memory.id);
        expect(event?.meta).toEqual({
          reason: "問い合わせで必要になった",
          supersededById: anchor.id,
        });
      });

      it("restoreSupersededBy は status='superseded' でない行を、superseded_by_id が一致していても巻き込まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-guard-anchor",
          }),
        );
        const progressed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-guard-progressed",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        // `superseded_by_id` が anchor を指したまま、さらに status だけが進んだ行
        // （`purge`/`sweepArchive` 等、superseded_by_id を消さない別の遷移を経由した行）
        // を模す。
        await store.updateStatus(ctx, progressed.id, "archived");

        const result = await store.restoreSupersededBy!(ctx, anchor.id, {
          at: new Date("2026-06-01T00:00:00.000Z"),
        });

        expect(result.restored).toEqual([]);
        const after = await store.get(ctx, progressed.id);
        expect(after?.status).toBe("archived"); // 触られていない
        expect(after?.supersededById).toBe(anchor.id); // 触られていない
        expect(await listEventsForMemory(ctx, progressed.id)).toEqual([]);
      });

      it("restoreSupersededBy は別テナントの行を巻き込まない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const anchorA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "restore-superseded-tenant-anchor",
          }),
        );
        const supersededA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "restore-superseded-tenant-a",
            status: "superseded",
            supersededById: anchorA.id,
          }),
        );
        // 別テナントにも、superseded の行が在る。
        // ⚠ ADR 0439 より前は、この行が A の anchor の id を `superseded_by_id` に持つ形（別テナントを指す参照）を
        // この it が API で作っていた。その形は書けなくなったので、B 自身の anchor を指す行にした。A の anchor を指す
        // B の行（生 SQL で仕込む形）に対する歯は、`packages/postgres` の
        // `cross-tenant-reference-check.postgres.test.ts` にある。
        const anchorB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "restore-superseded-tenant-anchor-b",
          }),
        );
        const supersededB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "restore-superseded-tenant-b",
            status: "superseded",
            supersededById: anchorB.id,
          }),
        );

        const result = await store.restoreSupersededBy!(ctxA, anchorA.id, {
          at: new Date("2026-06-01T00:00:00.000Z"),
        });

        expect(result.restored.map((m) => m.id)).toEqual([supersededA.id]);
        const bAfter = await store.get(ctxB, supersededB.id);
        expect(bAfter?.status).toBe("superseded"); // 触られていない
        expect(bAfter?.supersededById).toBe(anchorB.id);
      });

      it("restoreSupersededBy は対象が無くても例外を投げない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "restore-superseded-empty-anchor",
          }),
        );

        const result = await store.restoreSupersededBy!(ctx, anchor.id, {
          at: new Date("2026-06-01T00:00:00.000Z"),
        });

        expect(result.restored).toEqual([]);
      });
    } else {
      it("restoreSupersededBy は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.restoreSupersededBy).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // previewRestoreSupersededBy（Issue #515。restoreSupersededBy を実際に呼ぶ前に
    // 群の内容を見る読み取り専用の口。restoreSupersededBy とは独立した任意メソッド）
    // -------------------------------------------------------------------

    if (supportsPreviewRestoreSupersededBy) {
      it("previewRestoreSupersededBy は restoreSupersededBy と同じ対象を選ぶが、一切書き込まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "preview-restore-anchor" }),
        );
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "preview-restore-a",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "preview-restore-b",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );

        const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id);

        expect(new Set(preview.candidates.map((c) => c.memoryId))).toEqual(new Set([a.id, b.id]));

        // 一切書き込んでいない——status/supersededById は不変、イベントも0件。
        const aAfter = await store.get(ctx, a.id);
        const bAfter = await store.get(ctx, b.id);
        expect(aAfter?.status).toBe("superseded");
        expect(aAfter?.supersededById).toBe(anchor.id);
        expect(bAfter?.status).toBe("superseded");
        expect(bAfter?.supersededById).toBe(anchor.id);
        expect(await listEventsForMemory(ctx, a.id)).toEqual([]);
        expect(await listEventsForMemory(ctx, b.id)).toEqual([]);
      });

      it("previewRestoreSupersededBy は対象の直近の superseded イベントの meta.reason を supersededReason として運ぶ。無ければ null", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "preview-reason-anchor" }),
        );
        // `withReason` は consolidate/reextract と同じ形で作る——`active` から
        // `updateStatusWithEvent` で `superseded` へ CAS しつつ、実際に `kind:
        // 'superseded'` のイベントを1件積む。`withoutReason` は最初から `superseded`
        // として作り、イベントは一切積まない——「対象は在るが由来は取れない」を
        // 意図的に作る。
        const withReason = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "preview-reason-with" }),
        );
        await store.updateStatusWithEvent(
          ctx,
          withReason.id,
          "superseded",
          { supersededById: anchor.id, expectedStatus: "active" },
          {
            tenantId: ctx.tenantId,
            memoryId: withReason.id,
            kind: "superseded",
            actor: { type: "system" },
            digestSnapshot: withReason.digest,
            meta: { reason: "consolidated" },
          },
        );
        const withoutReason = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "preview-reason-without",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );

        const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id);

        const byId = new Map(preview.candidates.map((c) => [c.memoryId, c.supersededReason]));
        expect(byId.get(withReason.id)).toBe("consolidated");
        expect(byId.get(withoutReason.id)).toBeNull();
      });

      it("previewRestoreSupersededBy は status='superseded' でない行を巻き込まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "preview-guard-anchor" }),
        );
        const progressed = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "preview-guard-progressed",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        await store.updateStatus(ctx, progressed.id, "archived");

        const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id);

        expect(preview.candidates).toEqual([]);
      });

      it("previewRestoreSupersededBy は別テナントの行を巻き込まない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const anchorA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "preview-tenant-anchor" }),
        );
        const supersededA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "preview-tenant-a",
            status: "superseded",
            supersededById: anchorA.id,
          }),
        );
        // ADR 0439: A の anchor を指す B の行は API で書けなくなったので、B 自身の anchor を指す行にした
        // （生 SQL で仕込む形の歯は、`packages/postgres` の `cross-tenant-reference-check.postgres.test.ts`）。
        const anchorB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "preview-tenant-anchor-b" }),
        );
        await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "preview-tenant-b",
            status: "superseded",
            supersededById: anchorB.id,
          }),
        );

        const preview = await store.previewRestoreSupersededBy!(ctxA, anchorA.id);

        expect(preview.candidates.map((c) => c.memoryId)).toEqual([supersededA.id]);
      });

      it("previewRestoreSupersededBy は対象が無くても例外を投げない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "preview-empty-anchor" }),
        );

        const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id);

        expect(preview.candidates).toEqual([]);
      });
    } else {
      it("previewRestoreSupersededBy は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.previewRestoreSupersededBy).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // onlyMemoryIds フィルタ（Issue #515 方向①、ADR 0258。restoreSupersededBy?/
    // previewRestoreSupersededBy? の filter.onlyMemoryIds——群を操作単位に絞る任意の
    // 積集合フィルタ）
    //
    // ⚠ `supportsOnlyMemoryIdsFilter` は既存の8本と違い**任意**である。3状態を
    // 区別する（ADR 0015 と同じ規律——走らなかったことと走って通ったことを、
    // 出力の上で区別できる形にする）。
    // -------------------------------------------------------------------

    if (supportsOnlyMemoryIdsFilter === true) {
      if (supportsRestoreSupersededBy) {
        it("restoreSupersededBy に onlyMemoryIds を渡すと、その積集合だけが戻る", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "only-ids-restore-anchor" }),
          );
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          const b = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-b",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          const now = new Date("2026-06-01T00:00:00.000Z");

          const result = await store.restoreSupersededBy!(
            ctx,
            anchor.id,
            { at: now },
            { onlyMemoryIds: [a.id] },
          );

          expect(result.restored.map((m) => m.id)).toEqual([a.id]);
          const bAfter = await store.get(ctx, b.id);
          expect(bAfter?.status).toBe("superseded");
          expect(bAfter?.supersededById).toBe(anchor.id);
        });

        it("restoreSupersededBy は onlyMemoryIds を省略すると従来どおり群全体が対象になる", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-omit-anchor",
            }),
          );
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-omit-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          const now = new Date("2026-06-01T00:00:00.000Z");

          const result = await store.restoreSupersededBy!(ctx, anchor.id, { at: now });

          expect(result.restored.map((m) => m.id)).toEqual([a.id]);
        });

        it("restoreSupersededBy に空配列の onlyMemoryIds を渡すと対象0件になる", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-empty-anchor",
            }),
          );
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-restore-empty-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          const now = new Date("2026-06-01T00:00:00.000Z");

          const result = await store.restoreSupersededBy!(
            ctx,
            anchor.id,
            { at: now },
            { onlyMemoryIds: [] },
          );

          expect(result.restored).toEqual([]);
        });
      }

      if (supportsPreviewRestoreSupersededBy) {
        it("previewRestoreSupersededBy に onlyMemoryIds を渡すと、restoreSupersededBy と同じ積集合を返す", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "only-ids-preview-anchor" }),
          );
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-preview-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-preview-b",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );

          const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id, {
            onlyMemoryIds: [a.id],
          });

          expect(preview.candidates.map((c) => c.memoryId)).toEqual([a.id]);
          // 書き込みは一切起きていない。
          const aAfter = await store.get(ctx, a.id);
          expect(aAfter?.status).toBe("superseded");
        });

        if (supportsRestoreSupersededBy) {
          it("restoreSupersededBy と previewRestoreSupersededBy は、同じ onlyMemoryIds に対して同じ対象を選ぶ", async () => {
            const store = await createStore();
            const ctx: Ctx = { tenantId: "tenant-1" };
            const anchor = await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "only-ids-parity-anchor",
              }),
            );
            const a = await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "only-ids-parity-a",
                status: "superseded",
                supersededById: anchor.id,
              }),
            );
            await store.createMemory(
              ctx,
              buildNewMemoryFixture({
                tenantId: "tenant-1",
                contentHash: "only-ids-parity-b",
                status: "superseded",
                supersededById: anchor.id,
              }),
            );

            const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id, {
              onlyMemoryIds: [a.id],
            });
            const now = new Date("2026-06-01T00:00:00.000Z");
            const result = await store.restoreSupersededBy!(
              ctx,
              anchor.id,
              { at: now },
              { onlyMemoryIds: [a.id] },
            );

            expect(preview.candidates.map((c) => c.memoryId)).toEqual(
              result.restored.map((m) => m.id),
            );
          });
        }
      }

      // Issue #1238 A5（#1195 の棚卸しが挙げた候補）: `onlyMemoryIds` に形式不正な
      // id（UUID の形をしていない文字列）が混ざっても例外にせず、群に居ないのと
      // 同じ扱いにする——`get`/`getMany`/`updateStatus` 等の形式不正な id の歯
      // （このファイル冒頭の doc コメント）と同じ規約を `onlyMemoryIds` にも課す。
      if (supportsRestoreSupersededBy) {
        it("restoreSupersededBy の onlyMemoryIds に形式不正な id が混ざっても例外にせず、形の正しい id だけが戻る", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-malformed-restore-anchor",
            }),
          );
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-malformed-restore-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );
          const now = new Date("2026-06-01T00:00:00.000Z");

          const result = await store.restoreSupersededBy!(
            ctx,
            anchor.id,
            { at: now },
            { onlyMemoryIds: ["not-a-uuid", a.id] },
          );

          expect(result.restored.map((m) => m.id)).toEqual([a.id]);
        });
      }

      if (supportsPreviewRestoreSupersededBy) {
        it("previewRestoreSupersededBy の onlyMemoryIds に形式不正な id が混ざっても例外にせず、形の正しい id だけが戻る", async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-1" };
          const anchor = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-malformed-preview-anchor",
            }),
          );
          const a = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "only-ids-malformed-preview-a",
              status: "superseded",
              supersededById: anchor.id,
            }),
          );

          const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id, {
            onlyMemoryIds: ["not-a-uuid", a.id],
          });

          expect(preview.candidates.map((c) => c.memoryId)).toEqual([a.id]);
        });
      }

      it("onlyMemoryIds はテナントをまたいで漏らさない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const anchorA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "only-ids-tenant-anchor-a" }),
        );
        const supersededA = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "only-ids-tenant-a",
            status: "superseded",
            supersededById: anchorA.id,
          }),
        );
        // tenant-b の Memory の id を tenant-a の呼び出しへ onlyMemoryIds として
        // 渡しても、tenant-a 側の対象には影響しない（tenant_id の等値条件が先に効く）。
        const anchorB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "only-ids-tenant-anchor-b" }),
        );
        const supersededB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({
            tenantId: "tenant-b",
            contentHash: "only-ids-tenant-b",
            status: "superseded",
            supersededById: anchorB.id,
          }),
        );

        if (supportsPreviewRestoreSupersededBy) {
          const preview = await store.previewRestoreSupersededBy!(ctxA, anchorA.id, {
            onlyMemoryIds: [supersededA.id, supersededB.id],
          });
          expect(preview.candidates.map((c) => c.memoryId)).toEqual([supersededA.id]);
        }
      });
    } else if (supportsOnlyMemoryIdsFilter === false) {
      it("onlyMemoryIds フィルタは実装していない——渡しても無視され、従来どおり群全体が対象になる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const anchor = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "only-ids-unsupported-anchor",
          }),
        );
        const a = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "only-ids-unsupported-a",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );
        const b = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "only-ids-unsupported-b",
            status: "superseded",
            supersededById: anchor.id,
          }),
        );

        if (supportsRestoreSupersededBy) {
          const now = new Date("2026-06-01T00:00:00.000Z");
          const result = await store.restoreSupersededBy!(
            ctx,
            anchor.id,
            { at: now },
            { onlyMemoryIds: [a.id] },
          );
          expect(new Set(result.restored.map((m) => m.id))).toEqual(new Set([a.id, b.id]));
        } else if (supportsPreviewRestoreSupersededBy) {
          const preview = await store.previewRestoreSupersededBy!(ctx, anchor.id, {
            onlyMemoryIds: [a.id],
          });
          expect(new Set(preview.candidates.map((c) => c.memoryId))).toEqual(new Set([a.id, b.id]));
        } else {
          // 群を選ぶメソッド自体が無い adapter——フィルタの有無を測る土台がない。
          expect(store.restoreSupersededBy).toBeUndefined();
          expect(store.previewRestoreSupersededBy).toBeUndefined();
        }
      });
    } else {
      // `supportsOnlyMemoryIdsFilter` を省略した adapter。
      //
      // ⛔ `it.skip` にしない——`it.skip` は vitest の要約で「skipped」件数に紛れ、
      // 他の理由での skip（`maybeIt` による自動 skip・live gate 系）と区別が
      // 付かなくなる（docs/conformance.md 参照）。代わりに、常に実行され常に緑で
      // 終わる named it を1本登録し、**test 名の文字列そのもの**で「検査していない」
      // ことを表す——CI のログ・vitest の出力・GitHub Actions の summary のどれを
      // 見ても、この名前がそのまま出る。
      it(`⚠ 未検査: supportsOnlyMemoryIdsFilter が指定されていない — adapter "${name}" に対して onlyMemoryIds フィルタの歯は検査していない`, () => {
        expect(supportsOnlyMemoryIdsFilter).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // aggregateScope（docs/recall.md §5 目次帯・第3階・「スコープの外延」マネージャー決定）
    // -------------------------------------------------------------------

    it("aggregateScope は subject ごとの件数を countKind 付きで返す（groups の総和 == totalInScope）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-2" }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      const byKey = new Map(aggregate.groups.map((g) => [g.key, g]));

      expect(byKey.get("user-1")?.count).toBe(2);
      expect(byKey.get("user-2")?.count).toBe(1);
      expect(aggregate.totalInScope).toBe(3);
      const sumOfGroups = aggregate.groups.reduce((sum, g) => sum + g.count, 0);
      expect(sumOfGroups).toBe(aggregate.totalInScope);
      for (const group of aggregate.groups) {
        expect(["exact", "lower_bound", "unknown"]).toContain(group.countKind);
      }
    });

    it("aggregateScope は subject_id が null の群を key: null として数える（D12）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: null }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.groups).toContainEqual(
        expect.objectContaining({ axis: "subject", key: null, count: 1 }),
      );
    });

    it("aggregateScope は scope.subjectId で絞り込める", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-2" }),
      );

      const aggregate = await store.aggregateScope(ctx, { subjectId: "user-1" });
      expect(aggregate.totalInScope).toBe(1);
    });

    // -------------------------------------------------------------------
    // opts.scopeAggregate（ADR 0384 案C）: 件数集計の明示的な opt-out。
    // -------------------------------------------------------------------

    it("aggregateScope は opts.scopeAggregate を省略しても、明示的に 'exact' を渡しても、同じ結果を返す（既定は1バイトも変わらない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-2", status: "archived" }),
      );

      const omitted = await store.aggregateScope(ctx, {});
      const explicitExact = await store.aggregateScope(ctx, {}, { scopeAggregate: "exact" });

      expect(explicitExact).toEqual(omitted);
      // 中身も実データを反映していることを確かめる（両方が揃って壊れている偽陽性を防ぐ）。
      expect(omitted.totalInScope).toBe(1);
      expect(omitted.filteredArchived).toEqual({ count: 1, countKind: "exact" });
      expect(omitted.countKind).toBe("exact");
    });

    it("aggregateScope は opts.scopeAggregate: 'skip' で groups が空・totalInScope が0・countKind が 'unknown' になる（digestBand は今日どおり出る）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory1 = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-2", status: "archived" }),
      );

      const skipped = await store.aggregateScope(
        ctx,
        {},
        { scopeAggregate: "skip", digestBand: { limit: 10, excludeMemoryIds: [] } },
      );

      expect(skipped.groups).toEqual([]);
      expect(skipped.totalInScope).toBe(0);
      expect(skipped.countKind).toBe("unknown");
      expect(skipped.filteredArchived).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredSuperseded).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredForgotten).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredPeriod).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredExpired).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredNotYetValid).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredTaxonomy).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.filteredDecayed).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.notIndexed.pending).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.notIndexed.failed).toEqual({ count: 0, countKind: "unknown" });
      expect(skipped.notIndexed.skipped).toEqual({ count: 0, countKind: "unknown" });
      // 目次帯は集計とは独立した経路（ADR 0384 案A の索引が支える）なので、"skip" でも
      // 今日どおり出る——ただし digestEligible（あと何件あるか）は件数の一種なので unknown。
      expect(skipped.digests.map((d) => d.memoryId)).toEqual([memory1.id]);
      expect(skipped.digestEligible).toEqual({ count: 0, countKind: "unknown" });
    });

    it("aggregateScope は opts.scopeAggregate: 'skip' かつ digestBand 省略なら digestEligible が今日どおり { count: 0, countKind: 'exact' }", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      const skipped = await store.aggregateScope(ctx, {}, { scopeAggregate: "skip" });
      expect(skipped.digests).toEqual([]);
      expect(skipped.digestEligible).toEqual({ count: 0, countKind: "exact" });
    });

    if (countScopeAggregateQueries !== undefined) {
      it(`aggregateScope: opts.scopeAggregate: 'skip' は件数集計のクエリを実際に発行しない（adapter "${name}"）`, async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
        );

        const queryCount = await countScopeAggregateQueries(() =>
          store.aggregateScope(ctx, {}, { scopeAggregate: "skip" }),
        );
        expect(queryCount).toBe(0);
      });

      it(`aggregateScope: opts.scopeAggregate: 'skip' は digestBand ありでも件数集計のクエリを発行しない（目次帯の SELECT は集計ではないので数えない）（adapter "${name}"）`, async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
        );

        let digestIds: string[] = [];
        const queryCount = await countScopeAggregateQueries(async () => {
          const result = await store.aggregateScope(
            ctx,
            {},
            { scopeAggregate: "skip", digestBand: { limit: 10, excludeMemoryIds: [] } },
          );
          digestIds = result.digests.map((d) => d.memoryId);
        });
        // 目次帯は実際に引かれている（帯を引かない実装が 0 本で通ってしまう偽陽性を防ぐ）。
        expect(digestIds).toEqual([memory.id]);
        expect(queryCount).toBe(0);
      });
    } else {
      // ⚠ 未検査（`docs/autonomy.md` ⛔ に従い it.skip にはしない）: この adapter は
      // `countScopeAggregateQueries` を渡していないため、"skip" が実際に集計の費用を
      // 払っていないかどうかは検査していない——`countKind: 'unknown'` を返すことまでは
      // 上の歯で検査済みだが、それが「値を隠しただけ」なのか「実際に集計しなかった」のかは
      // ここでは区別できない。
      it(`⚠ 未検査: countScopeAggregateQueries が指定されていない — adapter "${name}" に対して scopeAggregate: 'skip' が実際に集計コストを払わないかどうかは検査していない`, () => {
        expect(countScopeAggregateQueries).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // scope.includeSubjectless（Issue #608 項目③(b) / ADR 0286）: `subjectId` の等値絞りを
    // `subject_id IS NULL`（主題なし）まで広げる opt-in。
    // -------------------------------------------------------------------

    it("aggregateScope の scope.includeSubjectless: true なら、一致する subject と主題なし（null）の両方を totalInScope に含める", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: null }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-2" }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        subjectId: "user-1",
        includeSubjectless: true,
      });
      expect(aggregate.totalInScope).toBe(2);
      expect(aggregate.groups).toContainEqual(
        expect.objectContaining({ axis: "subject", key: "user-1", count: 1 }),
      );
      expect(aggregate.groups).toContainEqual(
        expect.objectContaining({ axis: "subject", key: null, count: 1 }),
      );
      expect(aggregate.groups).not.toContainEqual(
        expect.objectContaining({ axis: "subject", key: "user-2" }),
      );
    });

    it("aggregateScope の scope.includeSubjectless: 省略/false なら、主題なし（null）は今日どおり totalInScope に含めない（回帰）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: null }),
      );

      const omitted = await store.aggregateScope(ctx, { subjectId: "user-1" });
      const explicitFalse = await store.aggregateScope(ctx, {
        subjectId: "user-1",
        includeSubjectless: false,
      });

      expect(omitted.totalInScope).toBe(1);
      expect(explicitFalse.totalInScope).toBe(1);
    });

    it("aggregateScope の scope.includeSubjectless: subjectId 無しで true が渡っても、テナント全体（絞りなし）と同じになる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: "user-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", subjectId: null }),
      );

      const tenantWide = await store.aggregateScope(ctx, {});
      const withIncludeSubjectlessButNoSubjectId = await store.aggregateScope(ctx, {
        includeSubjectless: true,
      });

      expect(withIncludeSubjectlessButNoSubjectId.totalInScope).toBe(tenantWide.totalInScope);
      expect(tenantWide.totalInScope).toBe(2);
    });

    it("aggregateScope は status='archived' を totalInScope に含めず filteredArchived に計上する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "active" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "archived" }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredArchived.count).toBe(1);
      expect(aggregate.filteredSuperseded.count).toBe(0);
      expect(aggregate.filteredForgotten.count).toBe(0);
    });

    it("aggregateScope は status='superseded' と status='forgotten' を別々に計上する（ADR 0027、束ねない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      // 件数をわざと非対称にする（3 と 5）。これは実測の歯である
      // （オーナー指摘: `count(*) OVER ()` が `hnsw.ef_search` の設定値をそのまま返して
      // `exact` を名乗っていた事故が ADR 0008 の前例にある。「数えられるはずだ」は設計の
      // 主張であって値の主張ではないので、既知の真値と突き合わせて確かめる）。
      // 1件ずつでは、取り違え（superseded と forgotten を入れ替えて数える）も
      // 束ねたまま（両方を1つの filteredStatus のような欄に合算する）も検出できない。
      // 3 と 5 なら、束ねれば合計8になり、取り違えれば 5/3 と出る——どちらも必ず落ちる。
      const SUPERSEDED_COUNT = 3;
      const FORGOTTEN_COUNT = 5;
      for (let i = 0; i < SUPERSEDED_COUNT; i++) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", status: "superseded" }),
        );
      }
      for (let i = 0; i < FORGOTTEN_COUNT; i++) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", status: "forgotten" }),
        );
      }
      // active / archived も混ぜて、フィルタの取り違え（例えば status='active' まで
      // superseded/forgotten の列に混入する）が起きていないことも同時に検査する。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "active" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", status: "archived" }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredArchived.count).toBe(1);
      expect(aggregate.filteredSuperseded.count).toBe(SUPERSEDED_COUNT);
      expect(aggregate.filteredForgotten.count).toBe(FORGOTTEN_COUNT);
      // `countKind: 'exact'` という名乗り自体を歯にする（オーナー指摘の核）。
      expect(aggregate.filteredSuperseded.countKind).toBe("exact");
      expect(aggregate.filteredForgotten.countKind).toBe("exact");
    });

    it("aggregateScope は status='contested' を totalInScope に含める（段1と同じゲート）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // ADR 0140: `status: 'contested'` は `contestedWithId` 無しでは作れない
      // （`ContestedWithoutCompanionError`）。この歯の主題は aggregateScope の
      // ゲートであって contested の一対一ではないので、対向として使うだけの
      // companion を先に作る（companion 自身も active として totalInScope に入る）。
      const companion = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "contested-scope-companion" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "contested",
          contestedWithId: companion.id,
          contentHash: "contested-scope-subject",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      // companion（active）+ 本体（contested）の2件とも status IN ('active','contested') の
      // ゲートに入る。
      expect(aggregate.totalInScope).toBe(2);
    });

    it("aggregateScope は occurredAfter の外にある Memory を filteredPeriod に計上し、totalInScope から除く", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: new Date("2020-01-01T00:00:00.000Z"),
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        occurredAfter: new Date("2025-01-01T00:00:00.000Z"),
      });
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredPeriod.count).toBe(1);
    });

    // -----------------------------------------------------------------------
    // period の境界（ADR 0039）
    //
    // **同じ規則が4箇所で実装されている**——`recall-runtime.ts` の候補フィルタ、
    // `PostgresMemoryStore.aggregateScope`、`InMemoryMemoryStore.aggregateScope`、
    // `packages/core` のテスト用 `FakeMemoryStore.aggregateScope`。
    // 2026-09-06 時点では4つとも境界を含む（`>=` / `<=`）が、**それを測る歯が無かった。**
    // ⟹ 将来どれか1つを直したとき、他が追随しないと**返る件数と `omitted` の内訳が
    // 食い違い、`omitted` が嘘をつく。**
    //
    // ⚠ この適合テストが届くのは adapter の2つ（postgres / in-memory）だけである。
    // `recall-runtime.ts` と `packages/core` の fake には届かない（届かない理由と、
    // そちらを別に測っていることは ADR 0039 に書いた）。
    //
    // ⚠ フィクスチャは非対称にする。**「境界1件 / 内側3件 / 外側5件」**にしてあるのは、
    // 対称な件数（例: 内1・外1）だと**規則を丸ごと反転させても同じ数が出て、
    // 変異が素通りする**ためである（既存の歯がまさにその形だった——内1・外1で
    // `totalInScope=1, filteredPeriod=1`。反転しても同じ値になる）。
    // -----------------------------------------------------------------------

    /** 境界1件・内側 `inside` 件・外側 `outside` 件を作る。件数は必ず互いに違える。 */
    async function seedPeriodFixture(
      store: MemoryStore,
      ctx: Ctx,
      opts: { boundary: Date; inside: Date; outside: Date; inside_n: number; outside_n: number },
    ): Promise<void> {
      const make = async (occurredAt: Date, tag: string, n: number) => {
        for (let i = 0; i < n; i += 1) {
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              occurredAt,
              contentHash: `period-${tag}-${i}`,
            }),
          );
        }
      };
      await make(opts.boundary, "boundary", 1);
      await make(opts.inside, "inside", opts.inside_n);
      await make(opts.outside, "outside", opts.outside_n);
    }

    const PERIOD_CUTOFF = new Date("2026-06-01T00:00:00.000Z");
    const PERIOD_BEFORE_CUTOFF = new Date("2026-05-01T00:00:00.000Z");
    const PERIOD_AFTER_CUTOFF = new Date("2026-07-01T00:00:00.000Z");

    it("aggregateScope の occurredAfter は境界を含む（occurredAt === occurredAfter は残る）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedPeriodFixture(store, ctx, {
        boundary: PERIOD_CUTOFF,
        inside: PERIOD_AFTER_CUTOFF,
        outside: PERIOD_BEFORE_CUTOFF,
        inside_n: 3,
        outside_n: 5,
      });

      const aggregate = await store.aggregateScope(ctx, { occurredAfter: PERIOD_CUTOFF });
      // 境界1 + 内側3 = 4 が残り、外側5が落ちる。4 !== 5 なので、規則を反転させても
      // 境界を外しても、この2つの数の組は一致しない。
      expect(aggregate.totalInScope).toBe(4);
      expect(aggregate.filteredPeriod.count).toBe(5);
    });

    it("aggregateScope の occurredBefore は境界を含む（occurredAt === occurredBefore は残る）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedPeriodFixture(store, ctx, {
        boundary: PERIOD_CUTOFF,
        inside: PERIOD_BEFORE_CUTOFF,
        outside: PERIOD_AFTER_CUTOFF,
        inside_n: 3,
        outside_n: 5,
      });

      const aggregate = await store.aggregateScope(ctx, { occurredBefore: PERIOD_CUTOFF });
      expect(aggregate.totalInScope).toBe(4);
      expect(aggregate.filteredPeriod.count).toBe(5);
    });

    it("⚠ 鳴ってはいけない側: occurredAfter も occurredBefore も渡さなければ period は一切絞らない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await seedPeriodFixture(store, ctx, {
        boundary: PERIOD_CUTOFF,
        inside: PERIOD_AFTER_CUTOFF,
        outside: PERIOD_BEFORE_CUTOFF,
        inside_n: 3,
        outside_n: 5,
      });

      const aggregate = await store.aggregateScope(ctx, {});
      // 9件すべてが残り、filteredPeriod は 0。これを測らないと、
      // 「常に絞る」側へ倒しても誰も気づかない。
      expect(aggregate.totalInScope).toBe(9);
      expect(aggregate.filteredPeriod.count).toBe(0);
    });

    it("aggregateScope の period は、occurredAt が null の Memory には recordedAt を当てる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // occurredAt は渡さない（null のまま）。recordedAt だけを内側/外側に置く。
      // 件数を 2 対 7 と違えてあるので、取り違えても束ねても別の値になる。
      for (let i = 0; i < 2; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            recordedAt: PERIOD_AFTER_CUTOFF,
            contentHash: `period-null-inside-${i}`,
          }),
        );
      }
      for (let i = 0; i < 7; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            recordedAt: PERIOD_BEFORE_CUTOFF,
            contentHash: `period-null-outside-${i}`,
          }),
        );
      }

      const aggregate = await store.aggregateScope(ctx, { occurredAfter: PERIOD_CUTOFF });
      expect(aggregate.totalInScope).toBe(2);
      expect(aggregate.filteredPeriod.count).toBe(7);
    });

    // -----------------------------------------------------------------------
    // aggregateScope の validAt ゲート（Issue #280、Issue #202 第2弾）
    //
    // `period` と同じ4箇所の複製先——`recall-runtime.ts` の候補フィルタ、
    // `PostgresMemoryStore.aggregateScope`、`InMemoryMemoryStore.aggregateScope`、
    // `packages/core` のテスト用 `FakeMemoryStore.aggregateScope`——を持つ。この適合テストが
    // 届くのは adapter の2つ（postgres / in-memory）だけである（period と同じ限界）。
    // -----------------------------------------------------------------------

    const VALID_AT = new Date("2026-06-01T00:00:00.000Z");

    it("aggregateScope は validUntil が validAt 以前の Memory を totalInScope から除き、filteredExpired に計上する（境界も落ちる、狭義の `>` の逆）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // 境界ちょうど（validUntil === validAt）は「もう真ではない」側——expired に入る。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", validUntil: VALID_AT }),
      );
      for (let i = 0; i < 4; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            validUntil: new Date(VALID_AT.getTime() - 1000),
            contentHash: `expired-${i}`,
          }),
        );
      }
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          validUntil: new Date(VALID_AT.getTime() + 1000),
        }),
      );

      const aggregate = await store.aggregateScope(ctx, { validAt: VALID_AT });
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredExpired.count).toBe(5);
      expect(aggregate.filteredExpired.countKind).toBe("exact");
      expect(aggregate.filteredNotYetValid.count).toBe(0);
    });

    it("aggregateScope は validFrom が validAt より後の Memory を totalInScope から除き、filteredNotYetValid に計上する（境界は含まれる側）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // 境界ちょうど（validFrom === validAt）は「もう真になっている」側——in scope。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", validFrom: VALID_AT }),
      );
      for (let i = 0; i < 6; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            validFrom: new Date(VALID_AT.getTime() + 1000),
            contentHash: `not-yet-valid-${i}`,
          }),
        );
      }

      const aggregate = await store.aggregateScope(ctx, { validAt: VALID_AT });
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredNotYetValid.count).toBe(6);
      expect(aggregate.filteredNotYetValid.countKind).toBe("exact");
      expect(aggregate.filteredExpired.count).toBe(0);
    });

    it("⚠ 鳴ってはいけない側: validAt を渡さなければ validity は一切絞らない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          validFrom: new Date("2099-01-01T00:00:00.000Z"),
          contentHash: "far-future",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.totalInScope).toBe(2);
      expect(aggregate.filteredExpired.count).toBe(0);
      expect(aggregate.filteredNotYetValid.count).toBe(0);
    });

    it("aggregateScope は validFrom/validUntil が両方 null の Memory を、どの validAt でも in scope のまま数える（マネージャー決定1）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", validFrom: null, validUntil: null }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        validAt: new Date("2099-01-01T00:00:00.000Z"),
      });
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredExpired.count).toBe(0);
      expect(aggregate.filteredNotYetValid.count).toBe(0);
    });

    // -----------------------------------------------------------------------
    // ⭐ 忘却ゲート（Issue #329 / ADR 0173）
    //
    // `aggregateScope` が数える `filteredDecayed` は、**段1の押し下げ
    // （`VectorFilter.decayFloorAtAfter`/`decayFloorSeqAfter`/`decayFloorAnyAxis`、
    // `vector-store.ts`）とまったく同じ述語**でなければならない——ここがずれると
    // 「段1で落ちた数」と「集約が数えた数」が黙って食い違い、`omitted` が嘘をつく。
    // ⚠ **ここは `validAt` と決定的に違う点が1つある**: 減衰しきった Memory は
    // `totalInScope` からも群カウントからも**除かれない**（スコープ内に在る）。
    // ⟹ 下の歯はすべて `totalInScope` を併せて固定する。
    // -----------------------------------------------------------------------

    const DECAY_AT = new Date("2026-06-01T00:00:00.000Z");

    it("aggregateScope は decayFloorAt が decayFloorAtAfter 以下の Memory を filteredDecayed に数える（境界も沈む側、狭義の `>`）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // 境界ちょうど（decayFloorAt === decayFloorAtAfter）は「沈んでいる」側
      // ——`VectorFilter.decayFloorAtAfter` が狭義の `>`（`decay_floor_at > $n`）だから。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", decayFloorAt: DECAY_AT }),
      );
      for (let i = 0; i < 3; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            decayFloorAt: new Date(DECAY_AT.getTime() - 1000),
            contentHash: `decayed-${i}`,
          }),
        );
      }
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: new Date(DECAY_AT.getTime() + 1000),
          contentHash: "alive",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, { decayFloorAtAfter: DECAY_AT });
      expect(aggregate.filteredDecayed.count).toBe(4);
      expect(aggregate.filteredDecayed.countKind).toBe("exact");
      // ⭐ `expired` と違い、**totalInScope からは除かれない**（5件すべてスコープ内）。
      expect(aggregate.totalInScope).toBe(5);
      expect(aggregate.groups.reduce((sum, g) => sum + g.count, 0)).toBe(5);
    });

    it("⚠ 鳴ってはいけない側: decayFloorAtAfter/decayFloorSeqAfter をどちらも渡さなければ filteredDecayed は 0（includeFullyDecayed: true の経路）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: new Date("2000-01-01T00:00:00.000Z"),
          // ⚠ 負の値は使えない——`memories_decay_seq_non_negative`（CHECK 制約）で
          // 本物の Postgres が弾く。【実測】2026-09-16、この歯を `-1` で書いて実際に踏んだ。
          // 「どの軸でも沈んでいる」を表すには 0 で足りる（`decayFloorSeqAfter` を
          // 渡さないので、そもそもこの列は読まれない、というのがこの歯の主張である）。
          decayFloorSeq: 0,
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.filteredDecayed.count).toBe(0);
      expect(aggregate.totalInScope).toBe(1);
    });

    it("aggregateScope は活動時計の軸（decayFloorSeqAfter）だけで数え、壁時計を見ない（ADR 0165 決めたこと1の 'activity'）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const farPast = new Date("2000-01-01T00:00:00.000Z");
      // 壁時計では全員沈んでいる。活動時計の軸だけで判定されなければならない。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: farPast,
          decayFloorSeq: 10, // 10 > 10 は false ⟹ 沈んでいる（境界も沈む側）
          contentHash: "seq-boundary",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: farPast,
          decayFloorSeq: 9,
          contentHash: "seq-below",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: farPast,
          decayFloorSeq: 11,
          contentHash: "seq-above",
        }),
      );
      // ⭐ decayFloorSeq が NULL（この軸に床が無い）は沈まない（ADR 0165 決めたこと4）
      // ——壁時計では沈んでいるのに、である。軸を取り違えた実装はここで赤くなる。
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: farPast,
          decayFloorSeq: null,
          contentHash: "seq-null",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, { decayFloorSeqAfter: 10 });
      expect(aggregate.filteredDecayed.count).toBe(2);
      expect(aggregate.filteredDecayed.countKind).toBe("exact");
      expect(aggregate.totalInScope).toBe(4);
    });

    it("⭐ decayFloorAnyAxis: true は2軸の OR（どちらかが生きていれば沈まない。'either' の4象限）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const alivePast = new Date(DECAY_AT.getTime() + 1000);
      const deadPast = new Date(DECAY_AT.getTime() - 1000);
      // (壁=生, 活=生) / (壁=生, 活=死) / (壁=死, 活=生) / (壁=死, 活=死)
      const quadrants: [string, Date, number][] = [
        ["alive-alive", alivePast, 11],
        ["alive-dead", alivePast, 9],
        ["dead-alive", deadPast, 11],
        ["dead-dead", deadPast, 9],
      ];
      for (const [name, decayFloorAt, decayFloorSeq] of quadrants) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            decayFloorAt,
            decayFloorSeq,
            contentHash: name,
          }),
        );
      }

      // OR（'either'）: 両方沈んだ1件だけが数えられる。
      const either = await store.aggregateScope(ctx, {
        decayFloorAtAfter: DECAY_AT,
        decayFloorSeqAfter: 10,
        decayFloorAnyAxis: true,
      });
      expect(either.filteredDecayed.count).toBe(1);

      // ⚠ 対照: `decayFloorAnyAxis` を渡さなければ AND（両軸とも生きていなければ沈む）
      // ——`vector-store.ts` が2条件を AND で積むのと同じ。**AND/OR を取り違えた実装は
      // この2つの期待値が入れ替わる。**
      const both = await store.aggregateScope(ctx, {
        decayFloorAtAfter: DECAY_AT,
        decayFloorSeqAfter: 10,
      });
      expect(both.filteredDecayed.count).toBe(3);
      expect(either.totalInScope).toBe(4);
      expect(both.totalInScope).toBe(4);
    });

    it("⭐ filteredDecayed は scope に従う: subjectId / period で絞ると、その中の減衰件数だけを数える", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const decayed = new Date(DECAY_AT.getTime() - 1000);
      const inPeriod = new Date("2026-03-01T00:00:00.000Z");
      const outOfPeriod = new Date("2025-03-01T00:00:00.000Z");
      // alice: 期間内に2件、期間外に1件（いずれも減衰済み）。bob: 期間内に1件（減衰済み）。
      for (const [subjectId, occurredAt, hash] of [
        ["alice", inPeriod, "alice-in-1"],
        ["alice", inPeriod, "alice-in-2"],
        ["alice", outOfPeriod, "alice-out"],
        ["bob", inPeriod, "bob-in"],
      ] as [string, Date, string][]) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            subjectId,
            occurredAt,
            decayFloorAt: decayed,
            contentHash: hash,
          }),
        );
      }

      const wholeTenant = await store.aggregateScope(ctx, { decayFloorAtAfter: DECAY_AT });
      expect(wholeTenant.filteredDecayed.count).toBe(4);

      const bySubject = await store.aggregateScope(ctx, {
        subjectId: "alice",
        decayFloorAtAfter: DECAY_AT,
      });
      expect(bySubject.filteredDecayed.count).toBe(3);

      const byPeriod = await store.aggregateScope(ctx, {
        occurredAfter: new Date("2026-01-01T00:00:00.000Z"),
        decayFloorAtAfter: DECAY_AT,
      });
      expect(byPeriod.filteredDecayed.count).toBe(3);
      expect(byPeriod.filteredPeriod.count).toBe(1);

      const both = await store.aggregateScope(ctx, {
        subjectId: "alice",
        occurredAfter: new Date("2026-01-01T00:00:00.000Z"),
        decayFloorAtAfter: DECAY_AT,
      });
      expect(both.filteredDecayed.count).toBe(2);
      expect(both.totalInScope).toBe(2);
    });

    it("⚠ filteredDecayed は scope の外（archived / period 外 / expired）を数えない——二重計上しない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const decayed = new Date(DECAY_AT.getTime() - 1000);
      const archived = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: decayed,
          contentHash: "archived-and-decayed",
        }),
      );
      await store.updateStatus(ctx, archived.id, "archived");
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: decayed,
          validUntil: new Date(DECAY_AT.getTime() - 5000),
          contentHash: "expired-and-decayed",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          decayFloorAt: decayed,
          contentHash: "plain-decayed",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        validAt: DECAY_AT,
        decayFloorAtAfter: DECAY_AT,
      });
      // archived と expired は既に別の札で名乗っている——`decayed` にも数えると
      // 呼び出し側から見て同じ Memory が2回落ちたことになる。
      expect(aggregate.filteredArchived.count).toBe(1);
      expect(aggregate.filteredExpired.count).toBe(1);
      expect(aggregate.filteredDecayed.count).toBe(1);
      expect(aggregate.totalInScope).toBe(1);
    });

    // -------------------------------------------------------------------
    // ⭐ 被覆の算術（Issue #352 / ADR 0174）
    //
    // `FilteredOmission.condition` は2群に分かれる——(甲) スコープを定義するゲートで
    // 落ちた＝`totalInScope` の**外**（`scopeRelation: "outside_scope"`。
    // archived/superseded/forgotten/period/expired/not_yet_valid）と、
    // (乙) スコープ内に居るまま到達しなかった＝`totalInScope` の**内**
    // （`scopeRelation: "within_scope"`。decayed）。
    //
    // **2群を名乗るだけでは、札と実際の数え方がずれても誰も気づかない。**
    // 型（`FILTERED_CONDITION_SCOPE_RELATION`）が「decayed は within_scope」と
    // 名乗っていても、`aggregateScope` の実装が実際にそう数えているかは別の検査を
    // 要る——ここではその**算術**を、既知の内訳を持つ fixture で検査する:
    //
    //   1. (乙) within_scope の filtered 件数は `totalInScope` の**部分集合**である
    //      （`count <= totalInScope`、かつ引くと実際に返りうる件数になる）。
    //   2. テナント内の全件数 = `totalInScope` + Σ(`outside_scope` の filtered 件数)。
    //
    // 各群を1件以上踏ませる（スコープ内で減衰していないもの5件・減衰しきったもの4件・
    // expired 3件・archived 2件・superseded/forgotten/period/not_yet_valid 各1件）。
    // -------------------------------------------------------------------

    it("⭐ 被覆の算術: within_scope(decayed) は totalInScope の部分集合、outside_scope の総和 + totalInScope = テナント全件数", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const decayGate = new Date("2026-06-01T00:00:00.000Z");
      const validAt = new Date("2026-06-01T00:00:00.000Z");
      const periodCutoff = new Date("2026-01-01T00:00:00.000Z");
      const inPeriod = new Date("2026-03-01T00:00:00.000Z");

      // (甲) outside_scope 群 — スコープを定義するゲートで落ちる。
      const ARCHIVED_N = 2;
      for (let i = 0; i < ARCHIVED_N; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            status: "archived",
            occurredAt: inPeriod,
            contentHash: `coverage-archived-${i}`,
          }),
        );
      }
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "superseded",
          occurredAt: inPeriod,
          contentHash: "coverage-superseded",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "forgotten",
          occurredAt: inPeriod,
          contentHash: "coverage-forgotten",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: new Date("2020-01-01T00:00:00.000Z"), // periodCutoff より前 ⟹ 外
          contentHash: "coverage-period",
        }),
      );
      const EXPIRED_N = 3;
      for (let i = 0; i < EXPIRED_N; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            occurredAt: inPeriod,
            validUntil: new Date(validAt.getTime() - 1000),
            contentHash: `coverage-expired-${i}`,
          }),
        );
      }
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: inPeriod,
          validFrom: new Date(validAt.getTime() + 1000),
          contentHash: "coverage-not-yet-valid",
        }),
      );

      // (乙) within_scope 群 — スコープ内に居るまま、到達しにくさ（decayed）で落ちる。
      const DECAYED_N = 4;
      for (let i = 0; i < DECAYED_N; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            occurredAt: inPeriod,
            decayFloorAt: new Date(decayGate.getTime() - 1000),
            contentHash: `coverage-decayed-${i}`,
          }),
        );
      }
      // スコープ内で、減衰していない（まだ生きている）記憶。
      const ALIVE_N = 5;
      for (let i = 0; i < ALIVE_N; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            occurredAt: inPeriod,
            decayFloorAt: new Date(decayGate.getTime() + 1000),
            contentHash: `coverage-alive-${i}`,
          }),
        );
      }

      const TOTAL_CREATED =
        ARCHIVED_N +
        1 /* superseded */ +
        1 /* forgotten */ +
        1 /* period */ +
        EXPIRED_N +
        1 /* not_yet_valid */ +
        DECAYED_N +
        ALIVE_N; // = 18

      const aggregate = await store.aggregateScope(ctx, {
        occurredAfter: periodCutoff,
        validAt,
        decayFloorAtAfter: decayGate,
      });

      // 前提: 各群が実際に1件以上踏まれていること（fixture がずれていないことの検算）。
      expect(aggregate.filteredArchived.count).toBe(ARCHIVED_N);
      expect(aggregate.filteredSuperseded.count).toBe(1);
      expect(aggregate.filteredForgotten.count).toBe(1);
      expect(aggregate.filteredPeriod.count).toBe(1);
      expect(aggregate.filteredExpired.count).toBe(EXPIRED_N);
      expect(aggregate.filteredNotYetValid.count).toBe(1);
      expect(aggregate.filteredDecayed.count).toBe(DECAYED_N);
      expect(aggregate.totalInScope).toBe(DECAYED_N + ALIVE_N);

      // --- 1. (乙) within_scope: filteredDecayed は totalInScope の部分集合 ---
      expect(FILTERED_CONDITION_SCOPE_RELATION.decayed).toBe("within_scope");
      expect(aggregate.filteredDecayed.count).toBeLessThanOrEqual(aggregate.totalInScope);
      // 引くと、実際に返りうる件数（=生きている記憶の件数）になる。
      const aliveInScope = aggregate.totalInScope - aggregate.filteredDecayed.count;
      expect(aliveInScope).toBe(ALIVE_N);

      // --- 2. (甲) outside_scope: totalInScope + Σ(outside_scope の filtered 件数) = 全件数 ---
      const OUTSIDE_SCOPE_COUNTS: Record<
        "archived" | "superseded" | "forgotten" | "period" | "expired" | "not_yet_valid",
        number
      > = {
        archived: aggregate.filteredArchived.count,
        superseded: aggregate.filteredSuperseded.count,
        forgotten: aggregate.filteredForgotten.count,
        period: aggregate.filteredPeriod.count,
        expired: aggregate.filteredExpired.count,
        not_yet_valid: aggregate.filteredNotYetValid.count,
      };
      for (const condition of Object.keys(
        OUTSIDE_SCOPE_COUNTS,
      ) as (keyof typeof OUTSIDE_SCOPE_COUNTS)[]) {
        // この等式は、各 condition が実際に "outside_scope" を名乗っている前提の上でだけ成り立つ
        // ——`FILTERED_CONDITION_SCOPE_RELATION` の値を1つでも取り違えると、この前提が崩れる
        // ことをまず固定してから、和を取る。
        expect(FILTERED_CONDITION_SCOPE_RELATION[condition]).toBe("outside_scope");
      }
      const outsideScopeTotal = Object.values(OUTSIDE_SCOPE_COUNTS).reduce(
        (sum, count) => sum + count,
        0,
      );
      expect(aggregate.totalInScope + outsideScopeTotal).toBe(TOTAL_CREATED);
    });

    it("aggregateScope は notIndexed を理由ごと（pending/failed/skipped）に分けて数え、totalInScope からは除かない", async () => {
      // 各理由の件数を**すべて異なる数**にする。同数だと、理由の取り違え
      // （例: failed を数えるべきところで skipped を数える）が起きても
      // 値が偶然一致して検出できない。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const counts = { pending: 1, failed: 2, skipped: 3, ready: 4 } as const;
      for (const [embeddingStatus, n] of Object.entries(counts)) {
        for (let i = 0; i < n; i += 1) {
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              embeddingStatus: embeddingStatus as EmbeddingStatus,
            }),
          );
        }
      }

      const aggregate = await store.aggregateScope(ctx, {});
      // 索引に載っていないものも in-scope である（目次帯には現れる）。
      expect(aggregate.totalInScope).toBe(10);
      expect(aggregate.notIndexed.pending.count).toBe(1);
      expect(aggregate.notIndexed.failed.count).toBe(2);
      expect(aggregate.notIndexed.skipped.count).toBe(3);
    });

    // -------------------------------------------------------------------
    // aggregateScope の digestBand（ADR 0073 決定7、目次帯・第2階）
    //
    // `opts.digestBand` を渡したときの `ScopeAggregate.digests`/`digestEligible` を検査する。
    // `PostgresMemoryStore`・`InMemoryMemoryStore` の両方にこの歯が当たる（`packages/core` の
    // `FakeMemoryStore` は `packages/testkit` に依存できないため、この適合テストは届かない
    // ——別途 `packages/core/src/__tests__/*.ts` の歯で検査されているはず）。
    // -------------------------------------------------------------------

    it("aggregateScope の digestBand: excludeMemoryIds に渡した id は digests に含まれない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const excluded = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "digest-band-exclude-1" }),
      );
      const kept = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "digest-band-exclude-2" }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [excluded.id] },
        },
      );
      const ids = aggregate.digests.map((d) => d.memoryId);
      expect(ids).not.toContain(excluded.id);
      expect(ids).toContain(kept.id);
    });

    it("aggregateScope の digestBand: digestEligible.count はスコープ内かつ除外されていないものの総数と一致する（limit を小さくしても減らない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const TOTAL = 5;
      for (let i = 0; i < TOTAL; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: `digest-band-eligible-${i}` }),
        );
      }

      const withHighLimit = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 100, excludeMemoryIds: [] },
        },
      );
      expect(withHighLimit.digestEligible.count).toBe(TOTAL);
      expect(withHighLimit.digestEligible.countKind).toBe("exact");

      const withLowLimit = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 2, excludeMemoryIds: [] },
        },
      );
      // limit を小さくしても digestEligible.count は減らない——limit を掛ける前の件数だから。
      expect(withLowLimit.digestEligible.count).toBe(TOTAL);
    });

    it("aggregateScope の digestBand: digests.length は limit を超えない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const LIMIT = 2;
      for (let i = 0; i < 5; i += 1) {
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: `digest-band-limit-${i}` }),
        );
      }

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: LIMIT, excludeMemoryIds: [] },
        },
      );
      expect(aggregate.digests.length).toBeLessThanOrEqual(LIMIT);
      expect(aggregate.digests).toHaveLength(LIMIT);
    });

    it("aggregateScope の digestBand: digests.length は digestEligible.count を超えない（excludeMemoryIds で候補を絞り、limit では律速しない非自明な入力）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const TOTAL = 5;
      const createdIds: MemoryId[] = [];
      for (let i = 0; i < TOTAL; i += 1) {
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: `digest-band-eligible-vs-count-${i}`,
          }),
        );
        createdIds.push(memory.id);
      }
      // 何件か除外することで digestEligible.count をスコープ内総数（TOTAL）より小さくする
      // ——既存の歯（digestEligible.count === TOTAL）と重ならない、非自明な入力にするため。
      const excluded = createdIds.slice(0, 2);

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          // limit は候補数より大きく取る——digests.length <= limit（既存の歯）に寄りかからず、
          // digests.length <= digestEligible.count を独立に検査するため。
          digestBand: { limit: 100, excludeMemoryIds: excluded },
        },
      );

      expect(aggregate.digestEligible.count).toBe(TOTAL - excluded.length);
      expect(aggregate.digests.length).toBeLessThanOrEqual(aggregate.digestEligible.count);
    });

    it("aggregateScope の digestBand: (occurredAt ?? recordedAt) の降順に並ぶ（occurredAt が null の行を含む）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const older = new Date("2020-01-01T00:00:00.000Z");
      const middle = new Date("2026-01-01T00:00:00.000Z");
      const newest = new Date("2026-06-01T00:00:00.000Z");

      const mOld = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: older,
          contentHash: "digest-band-order-old",
        }),
      );
      // occurredAt が null の行——recordedAt (middle) が実効時刻として使われるはず。
      const mNullOccurred = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: null,
          recordedAt: middle,
          contentHash: "digest-band-order-null-occurred",
        }),
      );
      const mNewest = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: newest,
          contentHash: "digest-band-order-newest",
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [] },
        },
      );
      expect(aggregate.digests.map((d) => d.memoryId)).toEqual([
        mNewest.id,
        mNullOccurred.id,
        mOld.id,
      ]);
    });

    it("aggregateScope の digestBand: 同値のときは id の降順で決定的に並ぶ", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const same = new Date("2026-03-01T00:00:00.000Z");
      const m1 = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: same,
          contentHash: "digest-band-tie-1",
        }),
      );
      const m2 = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: same,
          contentHash: "digest-band-tie-2",
        }),
      );

      const expectedOrder = [m1.id, m2.id].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [] },
        },
      );
      expect(aggregate.digests.map((d) => d.memoryId)).toEqual(expectedOrder);
    });

    it("aggregateScope の digestBand: archived/superseded/forgotten の Memory は digests にも digestEligible にも乗らない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const active = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "active",
          contentHash: "digest-band-status-active",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "archived",
          contentHash: "digest-band-status-archived",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "superseded",
          contentHash: "digest-band-status-superseded",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          status: "forgotten",
          contentHash: "digest-band-status-forgotten",
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [] },
        },
      );
      expect(aggregate.digests.map((d) => d.memoryId)).toEqual([active.id]);
      expect(aggregate.digestEligible.count).toBe(1);
    });

    it("aggregateScope の digestBand: period の外の Memory は digests にも digestEligible にも乗らない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const inside = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: PERIOD_AFTER_CUTOFF,
          contentHash: "digest-band-period-inside",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          occurredAt: PERIOD_BEFORE_CUTOFF,
          contentHash: "digest-band-period-outside",
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        { occurredAfter: PERIOD_CUTOFF },
        { digestBand: { limit: 10, excludeMemoryIds: [] } },
      );
      expect(aggregate.digests.map((d) => d.memoryId)).toEqual([inside.id]);
      expect(aggregate.digestEligible.count).toBe(1);
    });

    it("aggregateScope の digestBand: opts を渡さなければ digests は空・digestEligible.count は0", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "digest-band-no-opts" }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.digests).toEqual([]);
      expect(aggregate.digestEligible).toEqual({ count: 0, countKind: "exact" });
    });

    it("aggregateScope の digestBand: embedding_status が ready でない Memory も帯に乗る（スコープ内だから）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const pending = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          embeddingStatus: "pending",
          contentHash: "digest-band-embed-pending",
        }),
      );
      const failed = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          embeddingStatus: "failed",
          contentHash: "digest-band-embed-failed",
        }),
      );
      const skipped = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          embeddingStatus: "skipped",
          contentHash: "digest-band-embed-skipped",
        }),
      );
      const ready = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          embeddingStatus: "ready",
          contentHash: "digest-band-embed-ready",
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [] },
        },
      );
      const ids = aggregate.digests.map((d) => d.memoryId);
      expect(ids).toContain(pending.id);
      expect(ids).toContain(failed.id);
      expect(ids).toContain(skipped.id);
      expect(ids).toContain(ready.id);
      expect(aggregate.digestEligible.count).toBe(4);
    });

    it("aggregateScope の digestBand: 別テナントの Memory は乗らない", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "digest-band-tenant-a" }),
      );
      const memoryB = await store.createMemory(
        ctxB,
        buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "digest-band-tenant-b" }),
      );

      const aggregateB = await store.aggregateScope(
        ctxB,
        {},
        {
          digestBand: { limit: 10, excludeMemoryIds: [] },
        },
      );
      expect(aggregateB.digests.map((d) => d.memoryId)).toEqual([memoryB.id]);
      expect(aggregateB.digestEligible.count).toBe(1);
    });

    // -------------------------------------------------------------------
    // scope.labels（Issue #201 PR-B、[ADR 0323](../../../docs/decisions/0323-taxonomy-recall-filter.md)）:
    // taxonomy によるラベルの絞り込み。`attributes` とは違い、`totalInScope` から除かれ
    // かつ `filteredTaxonomy` として報告される（`period`/`validity` と同じ側——ADR 0323
    // 「前提として確認したこと」参照）。ここでの `scope.labels` は core が既に
    // `taxonomy_mode` の参加資格で解決した名前の配列であり、`MemoryStore` 自身は
    // `labels`/`memory_labels` テーブルの状態を一切見ない（`tags` の配列演算のみ、
    // ADR 0323「決定1」）。
    // -------------------------------------------------------------------

    it("aggregateScope は scope.labels で絞り込める。落ちた分は totalInScope から除かれ filteredTaxonomy に計上される", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["alpha"], contentHash: "labels-1" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["beta"], contentHash: "labels-2" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: [], contentHash: "labels-3" }),
      );

      const aggregate = await store.aggregateScope(ctx, { labels: ["alpha"] });
      expect(aggregate.totalInScope).toBe(1);
      expect(aggregate.filteredTaxonomy).toEqual({ count: 2, countKind: "exact" });
    });

    it("aggregateScope の scope.labels: 複数名は OR——いずれか1つでも tags に在れば残る", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "labels-or-1",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["beta"], contentHash: "labels-or-2" }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["gamma"],
          contentHash: "labels-or-3",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, { labels: ["alpha", "beta"] });
      expect(aggregate.totalInScope).toBe(2);
      expect(aggregate.filteredTaxonomy).toEqual({ count: 1, countKind: "exact" });
    });

    it("aggregateScope の scope.labels: 空配列は『何にも一致しない』——undefined（絞り込み無し）とは逆の結果になる（レビュー訂正、docs/memory-model.md §8）", async () => {
      // `RecallScope.labels: []` は、core（`recall-runtime.ts`）が「strict モードで
      // 参加資格のある名前が1つも無かった」ときに解決する形そのもの——`MemoryStore` は
      // taxonomy_mode を一切知らないので、ここでは resolved 済みの空配列を直接渡して
      // その契約だけを検査する（ADR 0323「決定2」訂正）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "labels-empty-1",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: [], contentHash: "labels-empty-2" }),
      );

      const emptyFilter = await store.aggregateScope(ctx, { labels: [] });
      expect(emptyFilter.totalInScope).toBe(0);
      expect(emptyFilter.filteredTaxonomy).toEqual({ count: 2, countKind: "exact" });

      // 対照: `undefined`（絞り込み無し）では両方とも in scope のまま——`[]` と
      // `undefined` が逆の結果になることを同じフィクスチャで直接確かめる。
      const noFilter = await store.aggregateScope(ctx, {});
      expect(noFilter.totalInScope).toBe(2);
      expect(noFilter.filteredTaxonomy).toEqual({ count: 0, countKind: "exact" });
    });

    it("aggregateScope の scope.taxonomyGroupCandidates: scope.labels が空配列（strict で全滅）でも、被覆不変条件（distinct-coverage）は崩れない", async () => {
      // 「strict で proposed のラベルしか要求されなかった」場面を模す——絞り込み結果は
      // 0件だが、グルーピング自体は（別の呼び出しで）成立することを確認する。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "labels-empty-groups-1",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: [],
          contentHash: "labels-empty-groups-2",
        }),
      );

      // 絞り込みが空配列で「何にも一致しない」場合、taxonomyGroupCandidates を足しても
      // 群カウントは0件のまま（totalInScope 自体が0なので、被覆すべき対象が無い）。
      const aggregate = await store.aggregateScope(ctx, {
        labels: [],
        taxonomyGroupCandidates: ["alpha"],
      });
      expect(aggregate.totalInScope).toBe(0);
      expect(aggregate.groups.filter((g) => g.axis === "taxonomy")).toEqual([]);
    });

    it("scope.labels を渡さなければ filteredTaxonomy は常に0（既定動作を壊さない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "labels-none",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.filteredTaxonomy).toEqual({ count: 0, countKind: "exact" });
      expect(aggregate.totalInScope).toBe(1);
    });

    it("aggregateScope の digests（目次帯の候補）も scope.labels で絞られる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const matching = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "labels-digest-1",
        }),
      );
      const mismatching = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["beta"],
          contentHash: "labels-digest-2",
        }),
      );

      const aggregate = await store.aggregateScope(
        ctx,
        { labels: ["alpha"] },
        { digestBand: { limit: 10, excludeMemoryIds: [] } },
      );

      const digestIds = aggregate.digests.map((d) => d.memoryId);
      expect(digestIds).toContain(matching.id);
      expect(digestIds).not.toContain(mismatching.id);
      expect(aggregate.digestEligible.count).toBe(1);
    });

    // -------------------------------------------------------------------
    // scope.taxonomyGroupCandidates（Issue #201 PR-B、ADR 0323「決定5」）:
    // `axis: 'taxonomy'` の群カウント。呼び手が明示したとき（このフィールドを渡した
    // とき）だけ生成される——既定（`undefined`）では `groups` に `axis: 'taxonomy'` の
    // エントリが1件も現れない。
    //
    // 🔴 被覆不変条件（`docs/recall.md` §5、ADR 0323「決定6」）: `axis: 'subject'` とは
    // 違い、ラベルは多対多なので `axis: 'taxonomy'` の `count` の単純合計は
    // `totalInScope` と一致しない（超えうる）。保証されるのは「取りこぼしが無いこと」
    // （distinct-coverage）——スコープ内の全 Memory は、少なくとも1つのラベル群、
    // または残差群（`key: null`）のどちらかに必ず数えられる。以下の歯は、フィクスチャの
    // Memory 集合から独立に計算した期待値と突き合わせることでこれを直接検算する。
    // -------------------------------------------------------------------

    it("scope.taxonomyGroupCandidates を渡さなければ axis: 'taxonomy' の群は1件も生成されない（既定動作を壊さない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "groups-none",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {});
      expect(aggregate.groups.some((g) => g.axis === "taxonomy")).toBe(false);
    });

    it("aggregateScope の scope.taxonomyGroupCandidates: ラベルごとの群と残差（key: null）を、重複所属・無所属を混在させて厳密に数える（被覆不変条件、ADR 0323 決定6）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // (1) alpha のみ、(2) alpha+beta の両方、(3) 参加資格の候補に無いラベルのみ、
      // (4) 無タグ——の4パターンを混在させる。
      const onlyAlpha = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha"],
          contentHash: "groups-only-alpha",
        }),
      );
      const both = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha", "beta"],
          contentHash: "groups-both",
        }),
      );
      const nonCandidate = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["gamma"],
          contentHash: "groups-non-candidate",
        }),
      );
      const untagged = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", tags: [], contentHash: "groups-untagged" }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        taxonomyGroupCandidates: ["alpha", "beta"],
      });

      const taxonomyGroups = aggregate.groups.filter((g) => g.axis === "taxonomy");
      const byKey = new Map(taxonomyGroups.map((g) => [g.key, g]));
      expect(byKey.get("alpha")).toEqual({
        axis: "taxonomy",
        key: "alpha",
        count: 2,
        countKind: "exact",
      });
      expect(byKey.get("beta")).toEqual({
        axis: "taxonomy",
        key: "beta",
        count: 1,
        countKind: "exact",
      });
      // "gamma" は候補に無いので群にならない。
      expect(byKey.has("gamma")).toBe(false);
      // 残差（key: null）: 参加資格の候補ラベルを1つも持たない Memory（nonCandidate/untagged）。
      expect(byKey.get(null)).toEqual({
        axis: "taxonomy",
        key: null,
        count: 2,
        countKind: "exact",
      });

      // distinct-coverage の直接検算: フィクスチャの Memory 集合から独立に、
      // 「少なくとも1つの候補ラベルを持つ」か「残差」かで分類し直し、
      // 実装のグルーピングと矛盾しないことを確かめる（実装のクエリ結果に頼らない）。
      const candidateSet = new Set(["alpha", "beta"]);
      const fixtures = [
        { id: onlyAlpha.id, tags: ["alpha"] },
        { id: both.id, tags: ["alpha", "beta"] },
        { id: nonCandidate.id, tags: ["gamma"] },
        { id: untagged.id, tags: [] as string[] },
      ];
      const expectedResidualIds = fixtures
        .filter((f) => !f.tags.some((t) => candidateSet.has(t)))
        .map((f) => f.id);
      const expectedCoveredIds = fixtures
        .filter((f) => f.tags.some((t) => candidateSet.has(t)))
        .map((f) => f.id);
      expect(expectedResidualIds.sort()).toEqual([nonCandidate.id, untagged.id].sort());
      expect(expectedCoveredIds.sort()).toEqual([onlyAlpha.id, both.id].sort());
      // 全4件が totalInScope に数えられ、かつ「候補ラベルを持つ」と「残差」に
      // 排他的に分かれる（両方に数えられる・どちらにも数えられない Memory が無い）。
      expect(aggregate.totalInScope).toBe(4);
      expect(expectedCoveredIds.length + expectedResidualIds.length).toBe(aggregate.totalInScope);
    });

    it("aggregateScope の scope.taxonomyGroupCandidates: axis: 'subject' の被覆不変条件（合計 == totalInScope）は taxonomy を足しても崩れない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          subjectId: "subject-a",
          tags: ["alpha"],
          contentHash: "groups-subject-a",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          subjectId: "subject-b",
          tags: ["alpha", "beta"],
          contentHash: "groups-subject-b",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: [],
          contentHash: "groups-subject-none",
        }),
      );

      const aggregate = await store.aggregateScope(ctx, {
        taxonomyGroupCandidates: ["alpha", "beta"],
      });

      const subjectSum = aggregate.groups
        .filter((g) => g.axis === "subject")
        .reduce((sum, g) => sum + g.count, 0);
      expect(subjectSum).toBe(aggregate.totalInScope);
    });

    it("aggregateScope の scope.taxonomyGroupCandidates: scope.labels（絞り込み）の内側を数える", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["alpha", "beta"],
          contentHash: "groups-inner-1",
        }),
      );
      await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          tags: ["beta"],
          contentHash: "groups-inner-2",
        }),
      );

      // labels: ["alpha"] で絞り込むと、2件目（beta のみ）は totalInScope から除かれる
      // ——taxonomyGroupCandidates: ["beta"] のグルーピングも、その除かれた後の集合
      // （1件目だけ）を対象にする。
      const aggregate = await store.aggregateScope(ctx, {
        labels: ["alpha"],
        taxonomyGroupCandidates: ["beta"],
      });

      expect(aggregate.totalInScope).toBe(1);
      const betaGroup = aggregate.groups.find((g) => g.axis === "taxonomy" && g.key === "beta");
      expect(betaGroup).toEqual({ axis: "taxonomy", key: "beta", count: 1, countKind: "exact" });
    });

    // -------------------------------------------------------------------
    // createRecall（recall 段6「記録」。docs/recall.md §2 段6、ADR 0008）
    // -------------------------------------------------------------------

    it("createRecall は recallId を発行する", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        query: { text: "hello" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
      expect(typeof recallId).toBe("string");
      expect(recallId.length).toBeGreaterThan(0);
    });

    /**
     * [Issue #1237](https://github.com/takecchi/mnemora/issues/1237)「案1」: `record.createdAt`
     * を渡すと、書き込む行の `createdAt` にその値を使う——`runtime` が注入した時計をここへ
     * 渡すことで、recall の記録の時刻も注入した時計に従うようにする。
     */
    it("createRecall は record.createdAt を渡すと、書く行の createdAt にその値を使う", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const createdAt = new Date("2020-01-01T00:00:00.000Z");
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        createdAt,
        query: { text: "hello" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
      const record = await store.getRecall(ctx, recallId);
      expect(record?.createdAt).toEqual(createdAt);
    });

    /** ⭐ 非破壊の確認: `createdAt` を省略すると、今日どおり壁時計になる。 */
    it("createRecall は createdAt を省略すると、書く行の createdAt は壁時計になる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const startedAt = Date.now();
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        query: { text: "hello" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
      const record = await store.getRecall(ctx, recallId);
      expect(record!.createdAt.getTime()).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(record!.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    // -------------------------------------------------------------------
    // getRecall（Issue #298 / ADR 0155: createRecall と対になる読む口）
    // -------------------------------------------------------------------

    it("getRecall は createRecall が書いた行を、内訳つきで読み戻す", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "hash-get-recall-1" }),
      );
      const companion = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "hash-get-recall-2" }),
      );

      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: "subject-1",
        query: { text: "hello" },
        budget: { maxMemoryChars: 1000 },
        omitted: [],
        usage: {
          chars: 12,
          estimatedTokens: 3,
          counter: "heuristic",
          byTier: { full: 1, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 1, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [
          {
            memoryId: memory.id,
            score: {
              similarity: 0.9,
              decay: 1,
              tagMatch: 0,
              freshness: 1,
              strength: 1,
              total: 0.9,
            },
            retrievedVia: "ann",
          },
          {
            memoryId: companion.id,
            score: {
              decay: 1,
              tagMatch: 0,
              freshness: 1,
              strength: 1,
              total: 0,
            },
            retrievedVia: "mandatory_companion",
            companionOf: memory.id,
          },
        ],
      });

      const recall = await store.getRecall(ctx, recallId);
      expect(recall).not.toBeNull();
      expect(recall?.recallId).toBe(recallId);
      expect(recall?.tenantId).toBe("tenant-1");
      expect(recall?.subjectId).toBe("subject-1");
      expect(recall?.returnedMemories.breakdownCaptured).toBe(true);
      expect(recall?.returnedMemories.memories).toEqual([
        {
          memoryId: memory.id,
          score: { similarity: 0.9, decay: 1, tagMatch: 0, freshness: 1, strength: 1, total: 0.9 },
          retrievedVia: "ann",
        },
        {
          memoryId: companion.id,
          score: { decay: 1, tagMatch: 0, freshness: 1, strength: 1, total: 0 },
          retrievedVia: "mandatory_companion",
          companionOf: memory.id,
        },
      ]);
      expect(recall?.createdAt).toBeInstanceOf(Date);
    });

    it("getRecall は存在しない recallId に対して null を返す（例外にしない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      await expect(store.getRecall(ctx, randomUUID())).resolves.toBeNull();
    });

    it("getRecall は別テナントの recallId に対して null を返す（tenant scoping、ADR 0007）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const recallId = await store.createRecall(ctxA, {
        tenantId: "tenant-a",
        subjectId: null,
        query: { text: "hello" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
      await expect(store.getRecall(ctxB, recallId)).resolves.toBeNull();
    });

    it("getRecall は0件しか返さなかった recall を { breakdownCaptured: true, memories: [] } として読み戻す（ADR 0008 の族: 「無い」と「空」を同じ顔にしない）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        query: { text: "hello" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });
      const recall = await store.getRecall(ctx, recallId);
      expect(recall?.returnedMemories).toEqual({ breakdownCaptured: true, memories: [] });
    });

    it("getRecall は query を、渡した値のまま読み戻す（JSON を通る欄だけで組んだ query。Issue #1412 A11）", async () => {
      // `NewRecallRecord.query`/`RecallRecord.query` は `unknown`——`MemoryStore` 自身は
      // 中身を解釈せず、JSON として素通しする（`packages/core/src/recall.ts` の doc
      // コメント）。ここでは `RecallQuery` の JSON を通る欄（text・tags・attributes・
      // labels・limit・association）だけで組んだ値を使う。
      // ⚠ 日付3欄（occurredAfter/occurredBefore/validAt）と `vector` は入れない
      // ——adapter によって往復が違う（Issue #1206）。
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const query = {
        text: "hello world",
        tags: ["tag-a", "tag-b"],
        attributes: { region: "jp", verified: true },
        labels: ["registered-label"],
        limit: 5,
        association: 3,
      };
      const recallId = await store.createRecall(ctx, {
        tenantId: "tenant-1",
        subjectId: null,
        query,
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic",
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
        explain: { stages: [] },
        returnedMemories: [],
      });

      const recall = await store.getRecall(ctx, recallId);
      expect(recall?.query).toEqual(query);
    });

    // -------------------------------------------------------------------
    // 外部キー相当（ADR 0047）: `memories.source_observation_id` /
    // `superseded_by_id` / `contested_with_id` → 実在する行への参照、
    // `recall_usages.recall_id`/`memory_id` → 実在する行への参照。
    //
    // `packages/postgres/migrations/0001_init.sql` が実際に持つ外部キーであり、
    // Postgres は既にこれを制約として強制している。ここで検査するのは
    // 「in-memory 実装も同じ非対称を強制すること」——**存在だけ**を見る（一対一等の
    // 整合までは踏み込まない、ADR 0047「線を引いた場所」）。
    //
    // ⚠ すべて非対称: 「実在しない参照では失敗する」と「実在する参照では成功する」を
    // 同じ検査の中で見る。片方だけだと「常に失敗する」実装／「常に無視する」実装の
    // どちらかを緑にしてしまう。
    //
    // ⚠ `.rejects.toThrow()` を引数なしで使っている。Postgres 側はドライバの外部キー
    // 違反（`code: '23503'`、`packages/postgres/src/__tests__/foreign-key-violation.
    // postgres.test.ts` が識別できる印まで検査する）、in-memory 側はこのリポジトリが
    // 書いた `Error` であり、メッセージの文言を1つに揃える理由が無い
    // （`packages/postgres` は Postgres 自身の文言をそのまま漏らす設計——ADR 0047
    // 「Postgres 側は変更しない」）。ここで測りたいのは「存在しない参照を渡すと必ず失敗し、
    // 実在する参照では必ず成功する」という一点であり、メッセージの一致ではない。
    // -------------------------------------------------------------------

    it("createMemory は実在しない sourceObservationId に対して失敗し、実在する observation では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      await expect(
        store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            sourceObservationId: randomUUID(),
            contentHash: "hash-fk-source-observation-missing",
          }),
        ),
      ).rejects.toThrow();

      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          sourceObservationId: observation.id,
          contentHash: "hash-fk-source-observation-ok",
        }),
      );
      expect(created.sourceObservationId).toBe(observation.id);
    });

    it("createMemory は実在しない supersededById に対して失敗し、実在する Memory では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      await expect(
        store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            supersededById: randomUUID(),
            contentHash: "hash-fk-superseded-by-missing",
          }),
        ),
      ).rejects.toThrow();

      const target = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-fk-superseded-by-target",
        }),
      );
      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          supersededById: target.id,
          contentHash: "hash-fk-superseded-by-ok",
        }),
      );
      expect(created.supersededById).toBe(target.id);
    });

    it("createMemory は実在しない contestedWithId に対して失敗し、実在する Memory では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      await expect(
        store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contestedWithId: randomUUID(),
            contentHash: "hash-fk-contested-with-missing",
          }),
        ),
      ).rejects.toThrow();

      const target = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-fk-contested-with-target",
        }),
      );
      const created = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contestedWithId: target.id,
          contentHash: "hash-fk-contested-with-ok",
        }),
      );
      expect(created.contestedWithId).toBe(target.id);
    });

    it("updateStatus は実在しない supersededById に対して失敗し、実在する Memory では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      await expect(
        store.updateStatus(ctx, memory.id, "superseded", { supersededById: randomUUID() }),
      ).rejects.toThrow();

      const target = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-fk-update-status-superseded-by-target",
        }),
      );
      const updated = await store.updateStatus(ctx, memory.id, "superseded", {
        supersededById: target.id,
      });
      expect(updated.supersededById).toBe(target.id);
    });

    it("updateStatusWithEvent は実在しない supersededById に対して失敗し、実在する Memory では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      await expect(
        store.updateStatusWithEvent(
          ctx,
          memory.id,
          "superseded",
          { supersededById: randomUUID() },
          buildSupersedeEvent(ctx, memory.id, memory.digest),
        ),
      ).rejects.toThrow();

      const target = await store.createMemory(
        ctx,
        buildNewMemoryFixture({
          tenantId: "tenant-1",
          contentHash: "hash-fk-update-status-with-event-superseded-by-target",
        }),
      );
      const { memory: updated } = await store.updateStatusWithEvent(
        ctx,
        memory.id,
        "superseded",
        { supersededById: target.id },
        buildSupersedeEvent(ctx, memory.id, memory.digest),
      );
      expect(updated.supersededById).toBe(target.id);
    });

    it("recordUsage は実在しない recallId に対して失敗し、実在する recallId では成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));

      await expect(store.recordUsage(ctx, randomUUID(), [memory.id])).rejects.toThrow();

      const recallId = await prepareRecallId(ctx);
      const result = await store.recordUsage(ctx, recallId, [memory.id]);
      expect(result.insertedMemoryIds).toEqual([memory.id]);
    });

    it("recordUsage は実在しない memoryId を含むと全体が失敗し、実在する memoryId だけなら成功する（外部キー、ADR 0047）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      const recallId = await prepareRecallId(ctx);

      // ⚠ 実在する id と実在しない id を混ぜる。全体が失敗し、実在するほうも
      // 部分的に挿入されないことまでは、このテストでは踏み込まない
      // （「存在」だけを見る、ADR 0047の線）。
      await expect(store.recordUsage(ctx, recallId, [memory.id, randomUUID()])).rejects.toThrow();

      const result = await store.recordUsage(ctx, recallId, [memory.id]);
      expect(result.insertedMemoryIds).toEqual([memory.id]);
    });

    // -------------------------------------------------------------------
    // 別テナントの行を指す参照（ADR 0439。ADR 0398・0436 と同じ扱い）: `recordUsage` の `recallId`・`memoryIds`、
    // `createMemory` 系の `sourceObservationId`・`contestedWithId`・`supersededById`、`updateStatus*` と
    // `resolveContested*` の `supersededById` は、`ctx.tenantId` の行を指していなければ、何も書かずに
    // `… not found for tenant` で拒む。実在しない id と区別しない。
    // 各 it は、拒んだ後に自テナントの正しい参照なら書けること（断りすぎを防ぐ歯）まで見る。
    // ⚠ 適合テストから見えるのは store の口までである。別テナントを指す行が実際に書かれていないこと、
    // 被害側の `eraseTenant`・`purgeExpiredRecalls` が止まらないことは、Postgres の個別の歯が生 SQL で数えて縛る。
    // -------------------------------------------------------------------

    const FOREIGN_REFERENCE_EVENT = (ctx: Ctx, memoryId: MemoryId): NewMemoryEvent => ({
      tenantId: ctx.tenantId,
      memoryId,
      kind: "updated",
      actor: { type: "system" },
      digestSnapshot: "digest",
      meta: {},
    });

    it("recordUsage は別テナントの recall・memory を指すと拒み、何も書かない。自テナントの正しい参照なら書ける（ADR 0439）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-usage-a" }),
      );
      const memoryB = await store.createMemory(
        ctxB,
        buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-usage-b" }),
      );
      const recallA = await prepareRecallId(ctxA);
      const recallB = await prepareRecallId(ctxB);

      await expect(store.recordUsage(ctxA, recallA, [memoryB.id])).rejects.toThrow(
        /memory not found for tenant/,
      );
      // 自テナントと別テナントの記憶を混ぜても全体が拒まれ、自テナントの分も書かれない。
      await expect(store.recordUsage(ctxA, recallA, [memoryA.id, memoryB.id])).rejects.toThrow(
        /memory not found for tenant/,
      );
      await expect(store.recordUsage(ctxA, recallB, [memoryA.id])).rejects.toThrow(
        /recall not found for tenant/,
      );

      // 拒んだ後も、自テナントの正しい参照は書ける。（混ぜた呼び出しが部分的に書いていたら、ここは [] になる。）
      const ok = await store.recordUsage(ctxA, recallA, [memoryA.id]);
      expect(ok.insertedMemoryIds).toEqual([memoryA.id]);
    });

    it("recordUsageAndReinforce（任意メソッド、あれば）も、別テナントの recall・memory を指すと拒み、強化もしない（ADR 0439）", async () => {
      const store = await createStore();
      if (typeof store.recordUsageAndReinforce !== "function") {
        return;
      }
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-usage-reinforce-a" }),
      );
      const memoryB = await store.createMemory(
        ctxB,
        buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-usage-reinforce-b" }),
      );
      const recallA = await prepareRecallId(ctxA);
      const recallB = await prepareRecallId(ctxB);
      const at = new Date("2026-06-01T00:00:00.000Z");

      await expect(
        store.recordUsageAndReinforce(ctxA, recallA, [memoryA.id, memoryB.id], at),
      ).rejects.toThrow(/memory not found for tenant/);
      await expect(store.recordUsageAndReinforce(ctxA, recallB, [memoryA.id], at)).rejects.toThrow(
        /recall not found for tenant/,
      );
      expect((await store.get(ctxA, memoryA.id))?.lastReinforcedAt).toBeNull();
      expect((await store.get(ctxB, memoryB.id))?.lastReinforcedAt).toBeNull();

      const ok = await store.recordUsageAndReinforce(ctxA, recallA, [memoryA.id], at);
      expect(ok.insertedMemoryIds).toEqual([memoryA.id]);
    });

    it("createMemory・createMemoryWithOutbox は別テナントの observation・memory を指す参照を拒み、何も書かない。自テナントの参照なら書ける（ADR 0439）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const observationA = await store.createObservation(
        ctxA,
        buildNewObservationFixture({ tenantId: "tenant-a" }),
      );
      const observationB = await store.createObservation(
        ctxB,
        buildNewObservationFixture({ tenantId: "tenant-b" }),
      );
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-create-a" }),
      );
      const memoryB = await store.createMemory(
        ctxB,
        buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-create-b" }),
      );

      await expect(
        store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-create-src",
            sourceObservationId: observationB.id,
          }),
        ),
      ).rejects.toThrow(/observation not found for tenant/);
      await expect(
        store.createMemoryWithOutbox(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-create-src-outbox",
            sourceObservationId: observationB.id,
          }),
          ["embed"],
        ),
      ).rejects.toThrow(/observation not found for tenant/);
      await expect(
        store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-create-contested",
            status: "contested",
            contestedWithId: memoryB.id,
          }),
        ),
      ).rejects.toThrow(/memory not found for tenant/);
      await expect(
        store.createMemoryWithOutbox(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-create-contested-outbox",
            status: "contested",
            contestedWithId: memoryB.id,
          }),
          ["embed"],
        ),
      ).rejects.toThrow(/memory not found for tenant/);
      await expect(
        store.createMemory(
          ctxA,
          buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-create-superseded",
            status: "superseded",
            supersededById: memoryB.id,
          }),
        ),
      ).rejects.toThrow(/memory not found for tenant/);

      // 行は書かれていない（A の ctx から、B の observation を指す行は見えない）。
      expect(await store.listBySourceObservationAllVersions(ctxA, observationB.id)).toEqual([]);

      // 拒んだ後も、自テナントの正しい参照なら書ける。
      const withSource = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({
          tenantId: "tenant-a",
          contentHash: "xref-create-src-ok",
          sourceObservationId: observationA.id,
        }),
      );
      expect(withSource.sourceObservationId).toBe(observationA.id);
      const contested = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({
          tenantId: "tenant-a",
          contentHash: "xref-create-contested-ok",
          status: "contested",
          contestedWithId: memoryA.id,
        }),
      );
      expect(contested.contestedWithId).toBe(memoryA.id);
      const superseded = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({
          tenantId: "tenant-a",
          contentHash: "xref-create-superseded-ok",
          status: "superseded",
          supersededById: memoryA.id,
        }),
      );
      expect(superseded.supersededById).toBe(memoryA.id);
    });

    it("updateStatus・updateStatusWithEvent は別テナントの memory を supersededById に取ると拒み、対象は変わらない。自テナントの参照なら書ける（ADR 0439）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const target = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-status-target" }),
      );
      const own = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-status-own" }),
      );
      const memoryB = await store.createMemory(
        ctxB,
        buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-status-b" }),
      );

      await expect(
        store.updateStatus(ctxA, target.id, "superseded", { supersededById: memoryB.id }),
      ).rejects.toThrow(/memory not found for tenant/);
      await expect(
        store.updateStatusWithEvent(
          ctxA,
          target.id,
          "superseded",
          { supersededById: memoryB.id },
          FOREIGN_REFERENCE_EVENT(ctxA, target.id),
        ),
      ).rejects.toThrow(/memory not found for tenant/);
      const unchanged = await store.get(ctxA, target.id);
      expect(unchanged?.status).toBe("active");
      expect(unchanged?.supersededById).toBeNull();
      expect(await listEventsForMemory(ctxA, target.id)).toEqual([]);

      const updated = await store.updateStatus(ctxA, target.id, "superseded", {
        supersededById: own.id,
      });
      expect(updated.supersededById).toBe(own.id);
      const viaEvent = await store.updateStatusWithEvent(
        ctxA,
        own.id,
        "superseded",
        { supersededById: target.id },
        FOREIGN_REFERENCE_EVENT(ctxA, own.id),
      );
      expect(viaEvent.memory.supersededById).toBe(target.id);
    });

    it("実在しない uuid・uuid でない id も、別テナントと同じ扱いで拒まれる（ADR 0439）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "xref-missing-a" }),
      );
      const recallId = await prepareRecallId(ctx);
      for (const missing of [randomUUID(), "not-a-uuid"]) {
        await expect(store.recordUsage(ctx, missing, [memory.id])).rejects.toThrow(
          /recall not found for tenant/,
        );
        await expect(store.recordUsage(ctx, recallId, [missing])).rejects.toThrow(
          /memory not found for tenant/,
        );
        await expect(
          store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: "tenant-1",
              contentHash: "xref-missing-src",
              sourceObservationId: missing,
            }),
          ),
        ).rejects.toThrow(/observation not found for tenant/);
        await expect(
          store.updateStatus(ctx, memory.id, "superseded", { supersededById: missing }),
        ).rejects.toThrow(/memory not found for tenant/);
      }
      expect((await store.get(ctx, memory.id))?.status).toBe("active");
      const ok = await store.recordUsage(ctx, recallId, [memory.id]);
      expect(ok.insertedMemoryIds).toEqual([memory.id]);
    });

    if (supportsSupersedeWithNewMemories === true) {
      it("supersedeWithNewMemories は news の別テナントを指す参照を拒み、news も supersede も書かない。自テナントの参照なら書ける（ADR 0439）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const observationA = await store.createObservation(
          ctxA,
          buildNewObservationFixture({ tenantId: "tenant-a" }),
        );
        const observationB = await store.createObservation(
          ctxB,
          buildNewObservationFixture({ tenantId: "tenant-b" }),
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-supersede-b" }),
        );
        const old = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-supersede-old" }),
        );
        const supersedeOld = (index: number) => [
          {
            id: old.id,
            supersededByIndex: index,
            expectedStatus: "active" as const,
            event: buildSupersedeEvent(ctxA, old.id, old.digest),
          },
        ];

        for (const [label, override] of [
          ["sourceObservationId", { sourceObservationId: observationB.id }],
          ["contestedWithId", { status: "contested" as const, contestedWithId: memoryB.id }],
          ["supersededById", { status: "superseded" as const, supersededById: memoryB.id }],
        ] as const) {
          await expect(
            store.supersedeWithNewMemories!(
              ctxA,
              [
                {
                  input: buildNewMemoryFixture({
                    tenantId: "tenant-a",
                    contentHash: `xref-supersede-new-${label}`,
                    ...override,
                  }),
                  jobKinds: ["embed"],
                },
              ],
              supersedeOld(0),
            ),
          ).rejects.toThrow(/not found for tenant/);
          expect((await store.get(ctxA, old.id))?.status).toBe("active");
        }
        expect(await store.listBySourceObservationAllVersions(ctxA, observationB.id)).toEqual([]);

        const ok = await store.supersedeWithNewMemories!(
          ctxA,
          [
            {
              input: buildNewMemoryFixture({
                tenantId: "tenant-a",
                contentHash: "xref-supersede-new-ok",
                sourceObservationId: observationA.id,
              }),
              jobKinds: ["embed"],
            },
          ],
          supersedeOld(0),
        );
        expect(ok.created[0]?.memory.sourceObservationId).toBe(observationA.id);
        expect((await store.get(ctxA, old.id))?.supersededById).toBe(ok.created[0]?.memory.id);
      });
    }

    if (supportsCreateMemoriesWithOutboxAndEvents === true) {
      it("createMemoriesWithOutboxAndEvents は別テナントを指す候補を dropped にし、自テナントの候補は書く（ADR 0439）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const observationA = await store.createObservation(
          ctxA,
          buildNewObservationFixture({ tenantId: "tenant-a" }),
        );
        const observationB = await store.createObservation(
          ctxB,
          buildNewObservationFixture({ tenantId: "tenant-b" }),
        );
        const buildCreated = (memory: Memory): NewMemoryEvent =>
          FOREIGN_REFERENCE_EVENT(ctxA, memory.id);
        const bad = {
          input: buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-batch-bad",
            sourceObservationId: observationB.id,
          }),
          jobKinds: ["embed" as const],
        };
        const good = {
          input: buildNewMemoryFixture({
            tenantId: "tenant-a",
            contentHash: "xref-batch-good",
            sourceObservationId: observationA.id,
          }),
          jobKinds: ["embed" as const],
        };

        await expect(
          store.createMemoriesWithOutboxAndEvents!(ctxA, [bad], buildCreated),
        ).rejects.toThrow(/observation not found for tenant/);

        const result = await store.createMemoriesWithOutboxAndEvents!(
          ctxA,
          [bad, good],
          buildCreated,
        );
        expect(result.written.map((w) => w.index)).toEqual([1]);
        expect(result.dropped.map((d) => d.index)).toEqual([0]);
        expect(String((result.dropped[0]?.error as Error).message)).toMatch(
          /observation not found for tenant/,
        );
        expect(await store.listBySourceObservationAllVersions(ctxA, observationB.id)).toEqual([]);
      });
    }

    if (supportsMarkContestedPair === true && supportsResolveContestedPair === true) {
      it("resolveContestedPair は別テナントの memory を supersededById に取ると拒み、対は contested のまま。自テナントの参照なら書ける（ADR 0439）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const first = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-pair-first" }),
        );
        const second = await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", contentHash: "xref-pair-second" }),
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-pair-b" }),
        );
        await store.markContestedPair!(
          ctxA,
          { id: first.id, event: FOREIGN_REFERENCE_EVENT(ctxA, first.id) },
          { id: second.id, event: FOREIGN_REFERENCE_EVENT(ctxA, second.id) },
        );

        await expect(
          store.resolveContestedPair!(
            ctxA,
            {
              id: first.id,
              status: "superseded",
              supersededById: memoryB.id,
              event: FOREIGN_REFERENCE_EVENT(ctxA, first.id),
            },
            { id: second.id, status: "active", event: FOREIGN_REFERENCE_EVENT(ctxA, second.id) },
          ),
        ).rejects.toThrow(/memory not found for tenant/);
        await expect(
          store.resolveContestedPair!(
            ctxA,
            { id: first.id, status: "active", event: FOREIGN_REFERENCE_EVENT(ctxA, first.id) },
            {
              id: second.id,
              status: "superseded",
              supersededById: memoryB.id,
              event: FOREIGN_REFERENCE_EVENT(ctxA, second.id),
            },
          ),
        ).rejects.toThrow(/memory not found for tenant/);
        expect((await store.get(ctxA, first.id))?.status).toBe("contested");
        expect((await store.get(ctxA, second.id))?.status).toBe("contested");

        const ok = await store.resolveContestedPair!(
          ctxA,
          {
            id: first.id,
            status: "superseded",
            supersededById: second.id,
            event: FOREIGN_REFERENCE_EVENT(ctxA, first.id),
          },
          { id: second.id, status: "active", event: FOREIGN_REFERENCE_EVENT(ctxA, second.id) },
        );
        expect(ok.first.supersededById).toBe(second.id);
      });
    }

    if (supportsMarkContestedGroup === true && supportsResolveContestedGroup === true) {
      it("resolveContestedGroup は別テナントの memory を supersededById に取ると拒み、群は contested のまま。自テナントの参照なら書ける（ADR 0439）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };
        const members = await Promise.all(
          ["xref-group-a", "xref-group-b", "xref-group-c"].map((contentHash) =>
            store.createMemory(ctxA, buildNewMemoryFixture({ tenantId: "tenant-a", contentHash })),
          ),
        );
        const memoryB = await store.createMemory(
          ctxB,
          buildNewMemoryFixture({ tenantId: "tenant-b", contentHash: "xref-group-other" }),
        );
        await store.markContestedGroup!(
          ctxA,
          members.map((m) => ({ id: m.id, event: FOREIGN_REFERENCE_EVENT(ctxA, m.id) })),
        );
        const resolveWith = (supersededById: MemoryId) =>
          store.resolveContestedGroup!(
            ctxA,
            members.map((m, i) => ({
              id: m.id,
              status: i === 0 ? ("active" as const) : ("superseded" as const),
              ...(i === 0 ? {} : { supersededById }),
              event: FOREIGN_REFERENCE_EVENT(ctxA, m.id),
            })),
          );

        await expect(resolveWith(memoryB.id)).rejects.toThrow(/memory not found for tenant/);
        for (const m of members) {
          expect((await store.get(ctxA, m.id))?.status).toBe("contested");
        }

        const ok = await resolveWith(members[0]!.id);
        expect(ok.members.filter((m) => m.supersededById === members[0]!.id)).toHaveLength(2);
      });
    }

    // -------------------------------------------------------------------
    // requeueEmbedJobs（ADR 0079: 索引に載っていない Memory を積み直す）
    //
    // ここで検査するのは「`embeddingStatus` が `pending` に戻ったか」ではなく
    // **「もう一度処理されるようになったか」**である——だから毎回
    // `claimEmbedJobs` まで見る（`claimEmbedJobs` の doc コメント参照）。
    // -------------------------------------------------------------------

    /**
     * 🔴 **`new Date()` をそのまま `now` に渡さないこと。**
     *
     * `claimBatch` は `available_at <= now` で絞る。かつて `requeueEmbedJobs` が積んだ行の
     * `available_at` は **DB 側の `now()`（マイクロ秒精度）**で書かれ、
     * JavaScript の `Date` は**ミリ秒までしか持たない**ので、同じミリ秒の中で
     * `available_at = 12:00:00.123456`、`new Date()` = `12:00:00.123`（切り捨て）に
     * なると、積んだばかりの行が `available_at <= now` を満たさず claim できなかった。
     * 今は `requeueEmbedJobs` も `writeOpts.now ?? new Date()`（JS の時刻・ミリ秒）を
     * `available_at` に入れるので、この食い違いの機構は無い（ADR 0355・0559）。
     *
     * ⚠ **これは当時 CI で実際に踏んだ。**同じ検査が `packages/postgres` のジョブでは緑、
     * ルートの test 門の DB 段では赤という**割れ方**をした（ADR 0079「測ったこと」）。
     * ミリ秒の端数次第で結果が変わるので、再実行すれば直るように見える種類の赤だった。
     * 下の値は歴史的な理由で残している。
     *
     * ⟹ 少しだけ未来を渡す。`leaseMs`（60秒）よりずっと小さいので、**既に claim 済みの
     * 行がリース切れとして再取得されることはない**（`claimed_at <= now - leaseMs` は
     * 成立しない）。
     */
    const CLAIM_NOW_SKEW_MS = 1_000;

    async function claimedMemoryIds(ctx: Ctx): Promise<unknown[]> {
      const jobs = await claimEmbedJobs(ctx, new Date(Date.now() + CLAIM_NOW_SKEW_MS));
      return jobs.map((job) => job.payload.memoryId);
    }

    it("requeueEmbedJobs は failed の Memory を pending へ戻し、運搬役が claim できる embed ジョブを積む", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.setEmbeddingStatus(ctx, memory.id, "failed");

      // 前提: この時点で claim できる embed ジョブは無い（`createMemory` は outbox に
      // 積まない＝「失敗が終端に達し、運ぶものが何も残っていない」状態と同じ形）。
      expect(await claimedMemoryIds(ctx)).toEqual([]);

      const result = await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 });

      // ⚠ 3つを1つの `toEqual` に並べる。分けて書くと、片方（outbox への INSERT）を
      // 落とした変異が「pending には戻っている」だけで緑になりうる。
      expect({
        requeued: result.requeued,
        requeuedIds: result.memoryIds,
        embeddingStatus: (await store.get(ctx, memory.id))?.embeddingStatus,
        claimable: await claimedMemoryIds(ctx),
      }).toEqual({
        requeued: 1,
        requeuedIds: [memory.id],
        embeddingStatus: "pending",
        claimable: [memory.id],
      });
    });

    /**
     * Issue #1237: 第3引数 `writeOpts.now` を渡すと、積み直した embed ジョブの `availableAt` に
     * その値を使う——壁時計より過去の `now` で claim しても取れる。壁時計のままだと、過去の時計を
     * 注入した runtime の `tick` は、`reembed` で積み直したジョブを取れない。
     */
    it("requeueEmbedJobs は writeOpts.now を渡すと、その時刻の claim で積み直したジョブが取れる", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const past = new Date("2020-01-01T00:00:00.000Z");
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.setEmbeddingStatus(ctx, memory.id, "failed");

      await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 }, { now: past });

      const jobs = await claimEmbedJobs(ctx, past);
      expect(
        jobs.map((job) => ({ memoryId: job.payload.memoryId, availableAt: job.availableAt })),
      ).toEqual([{ memoryId: memory.id, availableAt: past }]);
    });

    it("requeueEmbedJobs は pending の Memory も積み直せる（待っても解けない pending が在りうるため、ADR 0079）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      // `runtime.tick` の `processEmbedJob` は `memoryStore.get` を `try` の外で呼び、
      // `catch` の中の `setEmbeddingStatus(..., 'failed')` 自体も例外を投げうる。
      // どちらを通っても **outbox 行だけが終端になり、Memory は `pending` のまま**
      // 残る——`recall` はその行を `notIndexed.pending`（＝「待て」）として数え続ける。
      // ⚠ この状況が実際に発生することは観測していない（ADR 0079「確かめていないこと」）。
      // ここで作っているのは、その状態と**同じ形**（pending・claim できるジョブ無し）である。
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", embeddingStatus: "pending" }),
      );
      expect(await claimedMemoryIds(ctx)).toEqual([]);

      const result = await store.requeueEmbedJobs(ctx, { statuses: ["pending"], limit: 10 });

      expect({
        requeued: result.requeued,
        embeddingStatus: (await store.get(ctx, memory.id))?.embeddingStatus,
        claimable: await claimedMemoryIds(ctx),
      }).toEqual({
        requeued: 1,
        embeddingStatus: "pending",
        claimable: [memory.id],
      });
    });

    it("requeueEmbedJobs は statuses に無い embeddingStatus を対象にしない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const pendingMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "requeue-status-pending" }),
      );
      const readyMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "requeue-status-ready" }),
      );
      await store.setEmbeddingStatus(ctx, readyMemory.id, "ready");

      // `failed` だけを対象にする。`pending` も `ready` も残る。
      const result = await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 });

      expect({
        requeued: result.requeued,
        pendingUntouched: (await store.get(ctx, pendingMemory.id))?.embeddingStatus,
        readyUntouched: (await store.get(ctx, readyMemory.id))?.embeddingStatus,
        claimable: await claimedMemoryIds(ctx),
      }).toEqual({
        requeued: 0,
        pendingUntouched: "pending",
        readyUntouched: "ready",
        claimable: [],
      });
    });

    it("requeueEmbedJobs は memoryIds で対象を絞れるが、statuses の条件は外れない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const failedMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "requeue-ids-failed" }),
      );
      const readyMemory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "requeue-ids-ready" }),
      );
      await store.setEmbeddingStatus(ctx, failedMemory.id, "failed");
      await store.setEmbeddingStatus(ctx, readyMemory.id, "ready");

      // `ready` の行を名指ししても対象にならない（積は取るが `statuses` は外れない）。
      const result = await store.requeueEmbedJobs(ctx, {
        statuses: ["failed"],
        memoryIds: [readyMemory.id],
        limit: 10,
      });

      expect({
        requeued: result.requeued,
        readyUntouched: (await store.get(ctx, readyMemory.id))?.embeddingStatus,
        claimable: await claimedMemoryIds(ctx),
      }).toEqual({ requeued: 0, readyUntouched: "ready", claimable: [] });
    });

    it("requeueEmbedJobs は limit を超えて積み直さない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      for (const suffix of ["a", "b", "c"]) {
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: `requeue-limit-${suffix}` }),
        );
        await store.setEmbeddingStatus(ctx, memory.id, "failed");
      }

      const result = await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 2 });

      // ⚠ `requeued` だけでなく「積まれたジョブの数」と「まだ failed のまま残った数」も
      // 並べる——`limit` を無視する変異は、返り値だけを見る歯では捕まえられない
      // （`requeued` を `Math.min(..., limit)` で作り直せば緑になりうる）。
      const allMemories = await store.getMany(ctx, result.memoryIds);
      const claimable = await claimedMemoryIds(ctx);
      expect({
        requeued: result.requeued,
        requeuedIdCount: result.memoryIds.length,
        claimableCount: claimable.length,
        allRequeuedArePending: allMemories.every((m) => m.embeddingStatus === "pending"),
        claimableMatchesRequeued: [...claimable].sort().join(","),
        requeuedSorted: [...result.memoryIds].sort().join(","),
      }).toEqual({
        requeued: 2,
        requeuedIdCount: 2,
        claimableCount: 2,
        allRequeuedArePending: true,
        claimableMatchesRequeued: [...result.memoryIds].sort().join(","),
        requeuedSorted: [...result.memoryIds].sort().join(","),
      });
    });

    it("requeueEmbedJobs は archived / superseded / forgotten を対象にしない（aggregateScope の notIndexed と同じ集合）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(
        ctx,
        buildNewMemoryFixture({ tenantId: "tenant-1", contentHash: "requeue-archived" }),
      );
      await store.setEmbeddingStatus(ctx, memory.id, "failed");
      await store.updateStatus(ctx, memory.id, "archived");

      const result = await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 });

      expect({ requeued: result.requeued, claimable: await claimedMemoryIds(ctx) }).toEqual({
        requeued: 0,
        claimable: [],
      });
    });

    it("requeueEmbedJobs は他テナントの Memory を積み直さない（docs/architecture.md §3.7）", async () => {
      const store = await createStore();
      const ctxA: Ctx = { tenantId: "tenant-a" };
      const ctxB: Ctx = { tenantId: "tenant-b" };
      const memoryA = await store.createMemory(
        ctxA,
        buildNewMemoryFixture({ tenantId: "tenant-a" }),
      );
      await store.setEmbeddingStatus(ctxA, memoryA.id, "failed");

      const result = await store.requeueEmbedJobs(ctxB, { statuses: ["failed"], limit: 10 });

      expect({
        requeued: result.requeued,
        stillFailed: (await store.get(ctxA, memoryA.id))?.embeddingStatus,
        claimableInB: await claimedMemoryIds(ctxB),
      }).toEqual({ requeued: 0, stillFailed: "failed", claimableInB: [] });
    });

    it("requeueEmbedJobs は対象が0件でも例外を投げない", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };

      const result = await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 });
      expect(result).toEqual({ requeued: 0, memoryIds: [] });
    });

    it("requeueEmbedJobs は形式不正な memoryId だけを渡されたら 0 件で返す（getMany と同じ「静かに落とす」）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.setEmbeddingStatus(ctx, memory.id, "failed");

      const result = await store.requeueEmbedJobs(ctx, {
        statuses: ["failed"],
        memoryIds: ["does-not-exist"],
        limit: 10,
      });

      expect({
        requeued: result.requeued,
        stillFailed: (await store.get(ctx, memory.id))?.embeddingStatus,
      }).toEqual({ requeued: 0, stillFailed: "failed" });
    });

    it("requeueEmbedJobs はべき等ではない——2回呼べば embed ジョブは2件積まれる（ADR 0079 の契約）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const memory = await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1" }));
      await store.setEmbeddingStatus(ctx, memory.id, "failed");

      await store.requeueEmbedJobs(ctx, { statuses: ["failed"], limit: 10 });
      // 2回目は既に `pending` なので `statuses` に `pending` を含めて呼ぶ。
      await store.requeueEmbedJobs(ctx, { statuses: ["pending"], limit: 10 });

      const jobs = await claimEmbedJobs(ctx, new Date(Date.now() + CLAIM_NOW_SKEW_MS));
      expect(jobs.map((job) => job.payload.memoryId)).toEqual([memory.id, memory.id]);
    });

    // -------------------------------------------------------------------
    // listLabels / registerLabel（Issue #201、ADR 0318: taxonomy の語彙、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsLabels === true) {
      it("tags を持つ Memory を作ると、同じ名前の proposed ラベルが自動でできる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["project/mnemora", "urgent"] }),
        );

        const labels = await store.listLabels!(ctx);
        expect(labels).toEqual([
          { name: "project/mnemora", status: "proposed", proposedCount: 1, registeredAt: null },
          { name: "urgent", status: "proposed", proposedCount: 1, registeredAt: null },
        ]);
      });

      it("同じ tag を複数の Memory へ使うと proposedCount が積み上がる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "labels-count-1",
            tags: ["shared-tag"],
          }),
        );
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "labels-count-2",
            tags: ["shared-tag"],
          }),
        );

        const labels = await store.listLabels!(ctx);
        expect(labels).toEqual([
          { name: "shared-tag", status: "proposed", proposedCount: 2, registeredAt: null },
        ]);
      });

      it("1つの Memory の tags 内の重複は1回だけ数える", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["dup", "dup", "dup"] }),
        );

        const labels = await store.listLabels!(ctx);
        expect(labels).toEqual([
          { name: "dup", status: "proposed", proposedCount: 1, registeredAt: null },
        ]);
      });

      it("tags が空配列なら、ラベルは1件もできない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(ctx, buildNewMemoryFixture({ tenantId: "tenant-1", tags: [] }));

        expect(await store.listLabels!(ctx)).toEqual([]);
      });

      it("registerLabel: proposed なラベルを registered へ昇格できる（proposedCount は変えない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: "tenant-1", tags: ["candidate"] }),
        );

        const registered = await store.registerLabel!(ctx, "candidate");
        expect(registered.status).toBe("registered");
        expect(registered.proposedCount).toBe(1);
        expect(registered.registeredAt).not.toBeNull();

        const labels = await store.listLabels!(ctx);
        expect(labels).toEqual([
          {
            name: "candidate",
            status: "registered",
            proposedCount: 1,
            registeredAt: registered.registeredAt,
          },
        ]);
      });

      it("registerLabel: まだ誰も tags に使っていない名前も直接 registered として作れる", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        const registered = await store.registerLabel!(ctx, "brand-new");
        expect(registered).toEqual({
          name: "brand-new",
          status: "registered",
          proposedCount: 0,
          registeredAt: registered.registeredAt,
        });
        expect(registered.registeredAt).not.toBeNull();
      });

      it("registerLabel は冪等——2回呼んでも registeredAt は変わらない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        const first = await store.registerLabel!(ctx, "idempotent");
        const second = await store.registerLabel!(ctx, "idempotent");

        expect(second).toEqual(first);
      });

      it("registered に昇格した後は、同じ名前を tags に使っても proposedCount が進まない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-1" };

        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "registered-no-count-1",
            tags: ["promoted"],
          }),
        );
        const registered = await store.registerLabel!(ctx, "promoted");
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: "tenant-1",
            contentHash: "registered-no-count-2",
            tags: ["promoted"],
          }),
        );

        const labels = await store.listLabels!(ctx);
        expect(labels).toEqual([
          {
            name: "promoted",
            status: "registered",
            proposedCount: 1,
            registeredAt: registered.registeredAt,
          },
        ]);
      });

      it("テナント分離: 他テナントの tags からラベルはできない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "tenant-a" };
        const ctxB: Ctx = { tenantId: "tenant-b" };

        await store.createMemory(
          ctxA,
          buildNewMemoryFixture({ tenantId: "tenant-a", tags: ["only-in-a"] }),
        );

        expect(await store.listLabels!(ctxB)).toEqual([]);
        expect(await store.listLabels!(ctxA)).toEqual([
          { name: "only-in-a", status: "proposed", proposedCount: 1, registeredAt: null },
        ]);
      });

      // Issue #1238 A3（#1135 の棚卸しが挙げた候補）: ラベルのキーを区切り文字
      // （`::`）で繋いでいる実装は、`::` を含む tenantId で境目がずれると衝突しうる。
      // `packages/postgres/src/__tests__/labels-tenant-key.postgres.test.ts` が
      // 「testkit の InMemory」と「Postgres」を直接比べる形で既に固定していたが、
      // conformance suite 自体には歯が無かった。
      it("ラベルは `::` を含むテナントでも分かれる（区切り文字）", async () => {
        const store = await createStore();
        const a: Ctx = { tenantId: "joined-label-tenant-a" };
        const ab: Ctx = { tenantId: "joined-label-tenant-a::b" };

        await store.createMemory(
          ab,
          buildNewMemoryFixture({
            tenantId: ab.tenantId,
            contentHash: "joined-label-ab",
            tags: ["x"],
          }),
        );
        await store.createMemory(
          a,
          buildNewMemoryFixture({
            tenantId: a.tenantId,
            contentHash: "joined-label-a",
            tags: ["b::x"],
          }),
        );

        expect(await store.listLabels!(a)).toEqual([
          { name: "b::x", status: "proposed", proposedCount: 1, registeredAt: null },
        ]);
        expect(await store.listLabels!(ab)).toEqual([
          { name: "x", status: "proposed", proposedCount: 1, registeredAt: null },
        ]);
      });

      it("listLabels: ラベルが1件も無いテナントには空配列を返す（例外にしない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: `tenant-no-labels-${Math.random()}` };
        expect(await store.listLabels!(ctx)).toEqual([]);
      });

      // `listLabels` の doc: `name` のコードポイント順（Postgres の `COLLATE "C"` と同じ）の昇順。ロケール依存の自然順は
      // 契約に含めない。名前は、ロケール順（大文字小文字を寄せる）とも、UTF-16 コード単位順（JS の `<`。BMP の U+E000〜U+FFFF と
      // 補助面の文字で食い違う）とも、並びが変わる組にしてある。
      it("listLabels: name のコードポイント順で返す（ロケール順・UTF-16 コード単位順にしない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: `tenant-label-codepoint-order-${Math.random()}` };
        await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            tags: ["foo", "😀", "B", "_a", "！", "Foo"],
          }),
        );

        const labels = await store.listLabels!(ctx);
        expect(labels.map((label) => label.name)).toEqual(["B", "Foo", "_a", "foo", "！", "😀"]);
      });

      // 上の歯は、ラベルを createMemory 1回で作るので、挿入順がたまたま求める順と並びうる。ORDER BY（並べ替え）を外して挿入順に
      // 任せる実装を区別するため、コードポイント順の逆（降順）に、別々の呼び出しでラベルを作ってから読む。
      // 名前は ASCII と BMP・補助面の文字だけで、ロケール（ICU）に依存して並びが変わる組を使わない。
      it("listLabels: 別々の呼び出しでコードポイント順の逆に作ったラベルも、name のコードポイント順で返す", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: `tenant-label-order-separate-calls-${Math.random()}` };
        const descending = ["😀", "！", "foo", "_a", "Foo", "B"];
        for (const tag of descending) {
          await store.createMemory(
            ctx,
            buildNewMemoryFixture({ tenantId: ctx.tenantId, tags: [tag] }),
          );
        }

        const labels = await store.listLabels!(ctx);
        expect(labels.map((label) => label.name)).toEqual(["B", "Foo", "_a", "foo", "！", "😀"]);
      });

      it("listLabels は、大文字小文字だけが違う tenantId に登録したラベルを返さない（自分の綴りからは見える）", async () => {
        const store = await createStore();
        const suffix = Math.random();
        const upper: Ctx = { tenantId: `Tenant-Case-Labels-${suffix}` };
        const lower: Ctx = { tenantId: `tenant-case-labels-${suffix}` };
        await store.registerLabel!(upper, "label-only-upper");

        expect(await store.listLabels!(lower)).toEqual([]);
        expect((await store.listLabels!(upper)).map((label) => label.name)).toEqual([
          "label-only-upper",
        ]);
      });
    } else if (supportsLabels === false) {
      it("listLabels/registerLabel は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.listLabels).toBeUndefined();
        expect(store.registerLabel).toBeUndefined();
      });
    } else {
      // `supportsLabels` を省略した adapter（Issue #818）。`it.skip` にしない理由は
      // `supportsOnlyMemoryIdsFilter`/`supportsListActiveClaimPredicates` の同じ分岐を参照。
      it(`⚠ 未検査: supportsLabels が指定されていない — adapter "${name}" に対して listLabels/registerLabel の歯は検査していない`, () => {
        expect(supportsLabels).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // eraseTenant（Issue #1207 / ADR 0383: テナント消去、任意メソッド）
    // -------------------------------------------------------------------

    if (supportsEraseTenant) {
      it("eraseTenant は、大文字小文字だけが違う tenantId の行を消さない", async () => {
        const store = await createStore();
        const upper: Ctx = { tenantId: "Erase-Tenant-Case" };
        const lower: Ctx = { tenantId: "erase-tenant-case" };
        const upperMemory = await store.createMemory(
          upper,
          buildNewMemoryFixture({
            tenantId: upper.tenantId,
            contentHash: "erase-tenant-case-upper",
          }),
        );
        const lowerMemory = await store.createMemory(
          lower,
          buildNewMemoryFixture({
            tenantId: lower.tenantId,
            contentHash: "erase-tenant-case-lower",
          }),
        );

        await store.eraseTenant!(upper, { limit: 1000 });

        expect(await store.get(upper, upperMemory.id)).toBeNull();
        expect((await store.get(lower, lowerMemory.id))?.id).toBe(lowerMemory.id);
      });

      it("eraseTenant はテナントの行（memories/observations/recalls）を跡形なく消し、他テナントは無傷のまま残す", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "erase-tenant-a" };
        const ctxB: Ctx = { tenantId: "erase-tenant-b" };

        const seed = async (ctx: Ctx) => {
          const obs1 = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId }),
          );
          const obs2 = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId }),
          );
          const mem1 = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              sourceObservationId: obs1.id,
              extractorVersion: "v1",
              contentHash: `erase-tenant-${ctx.tenantId}-1`,
            }),
          );
          const mem2 = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              sourceObservationId: obs2.id,
              extractorVersion: "v1",
              contentHash: `erase-tenant-${ctx.tenantId}-2`,
            }),
          );
          const recallId = await store.createRecall(ctx, {
            tenantId: ctx.tenantId,
            subjectId: null,
            query: { text: "hello" },
            budget: null,
            omitted: [],
            usage: {
              chars: 0,
              estimatedTokens: 0,
              counter: "heuristic",
              byTier: { full: 0, digest: 0, index: 0 },
              indexChars: 0,
            },
            indexBand: { groups: [], totalInScope: 0, countKind: "exact" },
            explain: { stages: [] },
            returnedMemories: [],
          });
          return { obs1, obs2, mem1, mem2, recallId };
        };

        const a = await seed(ctxA);
        const b = await seed(ctxB);

        const result = await store.eraseTenant!(ctxA, { limit: 1000 });
        expect(result.kind).toBe("executed");
        if (result.kind !== "executed") {
          throw new Error("unreachable: this test has no cross-tenant reference to block on");
        }
        expect(result.deleted).toBeGreaterThan(0);
        expect(result.reachedLimit).toBe(false);

        // tenant-a: 消えている。
        expect(await store.get(ctxA, a.mem1.id)).toBeNull();
        expect(await store.get(ctxA, a.mem2.id)).toBeNull();
        expect(await store.getObservation(ctxA, a.obs1.id)).toBeNull();
        expect(await store.getObservation(ctxA, a.obs2.id)).toBeNull();
        expect(await store.getRecall(ctxA, a.recallId)).toBeNull();

        // tenant-b: 無傷のまま残る。
        expect((await store.get(ctxB, b.mem1.id))?.id).toBe(b.mem1.id);
        expect((await store.get(ctxB, b.mem2.id))?.id).toBe(b.mem2.id);
        expect((await store.getObservation(ctxB, b.obs1.id))?.id).toBe(b.obs1.id);
        expect((await store.getObservation(ctxB, b.obs2.id))?.id).toBe(b.obs2.id);
        expect((await store.getRecall(ctxB, b.recallId))?.tenantId).toBe(ctxB.tenantId);
      });

      it("eraseTenant は limit に達すると reachedLimit: true を返し、同じ opts で呼び直すと最終的に全部消える", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "erase-tenant-limit" };
        const memoryIds: MemoryId[] = [];
        for (let i = 0; i < 5; i++) {
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `erase-tenant-limit-${i}`,
            }),
          );
          memoryIds.push(memory.id);
        }

        const opts = { limit: 2 };
        let result = await store.eraseTenant!(ctx, opts);
        if (result.kind !== "executed") {
          throw new Error("unreachable: this test has no cross-tenant reference to block on");
        }
        expect(result.reachedLimit).toBe(true);

        let guard = 0;
        while (result.reachedLimit) {
          if (++guard > 20) {
            throw new Error(
              "eraseTenant did not converge after 20 retries — possible infinite loop",
            );
          }
          result = await store.eraseTenant!(ctx, opts);
          if (result.kind !== "executed") {
            throw new Error("unreachable: this test has no cross-tenant reference to block on");
          }
        }

        for (const id of memoryIds) {
          expect(await store.get(ctx, id)).toBeNull();
        }
      });

      it("eraseTenant は dryRun: true のとき、削除件数を返すが実際には何も消さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "erase-tenant-dry-run" };
        const memory = await store.createMemory(
          ctx,
          buildNewMemoryFixture({ tenantId: ctx.tenantId, contentHash: "erase-tenant-dry-run-1" }),
        );

        const result = await store.eraseTenant!(ctx, { limit: 1000, dryRun: true });
        if (result.kind !== "executed") {
          throw new Error("unreachable: this test has no cross-tenant reference to block on");
        }
        expect(result.deleted).toBeGreaterThan(0);

        const after = await store.get(ctx, memory.id);
        expect(after?.id).toBe(memory.id);
      });

      // 自己参照（superseded の組・contested の組）を持つテナントを作る。contested は
      // `markContestedPair`（任意メソッド）が無い adapter では作れないので、そのときは省く。
      const seedSelfReferences = async (
        store: MemoryStore,
        ctx: Ctx,
      ): Promise<{
        supersededOld: MemoryId;
        supersededNew: MemoryId;
        contestedFirst: MemoryId | null;
        contestedSecond: MemoryId | null;
      }> => {
        const supersededNew = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            contentHash: `erase-self-ref-${ctx.tenantId}-new`,
          }),
        );
        const supersededOld = await store.createMemory(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            contentHash: `erase-self-ref-${ctx.tenantId}-old`,
          }),
        );
        await store.updateStatus(ctx, supersededOld.id, "superseded", {
          supersededById: supersededNew.id,
        });
        let contestedFirst: MemoryId | null = null;
        let contestedSecond: MemoryId | null = null;
        if (store.markContestedPair) {
          const first = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `erase-self-ref-${ctx.tenantId}-c1`,
            }),
          );
          const second = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `erase-self-ref-${ctx.tenantId}-c2`,
            }),
          );
          await store.markContestedPair(
            ctx,
            {
              id: first.id,
              event: {
                tenantId: ctx.tenantId,
                memoryId: first.id,
                kind: "updated",
                actor: { type: "system" },
                digestSnapshot: first.digest,
                meta: { reason: "contested" },
              },
            },
            {
              id: second.id,
              event: {
                tenantId: ctx.tenantId,
                memoryId: second.id,
                kind: "updated",
                actor: { type: "system" },
                digestSnapshot: second.digest,
                meta: { reason: "contested" },
              },
            },
          );
          contestedFirst = first.id;
          contestedSecond = second.id;
        }
        return {
          supersededOld: supersededOld.id,
          supersededNew: supersededNew.id,
          contestedFirst,
          contestedSecond,
        };
      };

      const readSelfReferences = async (
        store: MemoryStore,
        ctx: Ctx,
        seeded: Awaited<ReturnType<typeof seedSelfReferences>>,
      ) => ({
        oldSupersededBy: (await store.get(ctx, seeded.supersededOld))?.supersededById ?? null,
        firstContestedWith:
          seeded.contestedFirst === null
            ? null
            : ((await store.get(ctx, seeded.contestedFirst))?.contestedWithId ?? null),
        secondContestedWith:
          seeded.contestedSecond === null
            ? null
            : ((await store.get(ctx, seeded.contestedSecond))?.contestedWithId ?? null),
      });

      it("eraseTenant は他テナントの自己参照（supersededById・contestedWithId）を書き換えない", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "erase-self-ref-a" };
        const ctxB: Ctx = { tenantId: "erase-self-ref-b" };
        const a = await seedSelfReferences(store, ctxA);
        const b = await seedSelfReferences(store, ctxB);
        const beforeB = await readSelfReferences(store, ctxB, b);
        expect(beforeB.oldSupersededBy).toBe(b.supersededNew);
        if (b.contestedFirst !== null) {
          expect(beforeB.firstContestedWith).toBe(b.contestedSecond);
          expect(beforeB.secondContestedWith).toBe(b.contestedFirst);
        }

        const result = await store.eraseTenant!(ctxA, { limit: 1000 });
        expect(result.kind).toBe("executed");
        expect(await store.get(ctxA, a.supersededOld)).toBeNull();

        // 他テナント B の2列は、消去の前後で1バイトも変わらない。
        expect(await readSelfReferences(store, ctxB, b)).toEqual(beforeB);
        expect((await store.get(ctxB, b.supersededOld))?.status).toBe("superseded");
      });

      it("eraseTenant は dryRun: true のとき、自己参照（supersededById・contestedWithId）を書き換えない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "erase-self-ref-dry-run" };
        const seeded = await seedSelfReferences(store, ctx);
        const before = await readSelfReferences(store, ctx, seeded);
        expect(before.oldSupersededBy).toBe(seeded.supersededNew);

        const result = await store.eraseTenant!(ctx, { limit: 1000, dryRun: true });
        expect(result.kind).toBe("executed");

        expect(await readSelfReferences(store, ctx, seeded)).toEqual(before);
      });

      it("eraseTenant は1回の呼び出しで limit を超えて消さない（limit: k の1回で deleted は k、残りはちょうど n-k）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "erase-tenant-exact-limit" };
        const ids: MemoryId[] = [];
        for (let i = 0; i < 5; i++) {
          const memory = await store.createMemory(
            ctx,
            buildNewMemoryFixture({
              tenantId: ctx.tenantId,
              contentHash: `erase-tenant-exact-limit-${i}`,
            }),
          );
          ids.push(memory.id);
        }

        const result = await store.eraseTenant!(ctx, { limit: 2 });
        if (result.kind !== "executed") {
          throw new Error("unreachable: this test has no cross-tenant reference to block on");
        }
        expect(result.deleted).toBeLessThanOrEqual(2);
        let remaining = 0;
        for (const id of ids) {
          if ((await store.get(ctx, id)) !== null) {
            remaining += 1;
          }
        }
        expect(remaining).toBe(3);
      });

      it("eraseTenant は他テナントの冪等キーを消さない（他テナントで同じ内容をもう一度書いても、二重には作られない）", async () => {
        const store = await createStore();
        const ctxA: Ctx = { tenantId: "erase-idempotency-a" };
        const ctxB: Ctx = { tenantId: "erase-idempotency-b" };
        const seed = async (ctx: Ctx) => {
          const observation = await store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId }),
          );
          const input = buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            sourceObservationId: observation.id,
            extractorVersion: "v1",
            contentHash: "erase-idempotency-shared-hash",
          });
          const first = await store.createMemoryWithOutbox(ctx, input, []);
          expect(first.created).toBe(true);
          return { input, memoryId: first.memory.id };
        };
        const a = await seed(ctxA);
        const b = await seed(ctxB);

        const result = await store.eraseTenant!(ctxA, { limit: 1000 });
        expect(result.kind).toBe("executed");
        expect(await store.get(ctxA, a.memoryId)).toBeNull();

        const again = await store.createMemoryWithOutbox(ctxB, b.input, []);
        expect(again.created).toBe(false);
        expect(again.memory.id).toBe(b.memoryId);
      });

      it("eraseTenant で消去した後、同じ tenantId を再利用して createObservation/createMemory を新規に作り直せる（以前の冪等キーとの衝突が残らない）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "erase-tenant-reuse" };

        const before = await store.createObservationWithOutbox(
          ctx,
          buildNewObservationFixture({
            tenantId: ctx.tenantId,
            externalId: "erase-tenant-reuse-ext",
          }),
          [],
        );
        expect(before.created).toBe(true);
        // 前提の確認: 消去前は同じ externalId で呼ぶと冪等に既存行を返す。
        const beforeAgain = await store.createObservationWithOutbox(
          ctx,
          buildNewObservationFixture({
            tenantId: ctx.tenantId,
            externalId: "erase-tenant-reuse-ext",
          }),
          [],
        );
        expect(beforeAgain.created).toBe(false);
        expect(beforeAgain.observation.id).toBe(before.observation.id);

        const beforeMemory = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            sourceObservationId: before.observation.id,
            extractorVersion: "v1",
            contentHash: "erase-tenant-reuse-hash",
          }),
          [],
        );
        expect(beforeMemory.created).toBe(true);

        const result = await store.eraseTenant!(ctx, { limit: 1000 });
        expect(result.kind).toBe("executed");

        // 消去後、同じ externalId・同じ contentHash で作り直すと、以前の行の痕跡なく
        // 新規に作られる（`created: true`・以前とは違う id）。
        const after = await store.createObservationWithOutbox(
          ctx,
          buildNewObservationFixture({
            tenantId: ctx.tenantId,
            externalId: "erase-tenant-reuse-ext",
          }),
          [],
        );
        expect(after.created).toBe(true);
        expect(after.observation.id).not.toBe(before.observation.id);

        const afterMemory = await store.createMemoryWithOutbox(
          ctx,
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            sourceObservationId: after.observation.id,
            extractorVersion: "v1",
            contentHash: "erase-tenant-reuse-hash",
          }),
          [],
        );
        expect(afterMemory.created).toBe(true);
        expect(afterMemory.memory.id).not.toBe(beforeMemory.memory.id);
        expect(await store.get(ctx, beforeMemory.memory.id)).toBeNull();
      });
    } else {
      it("eraseTenant は任意メソッドであり、この adapter は実装していない", async () => {
        const store = await createStore();
        expect(store.eraseTenant).toBeUndefined();
      });
    }

    // -------------------------------------------------------------------
    // 穴 O-6-3（ADR 0424）: contentHash の NUL。`content`/`digest`/`tags`/`subjectId` の NUL は
    // インメモリが明示の例外で拒んでいたが、contentHash だけ検査が無く、インメモリは保存してしまい、
    // Postgres は DB の生の例外（`invalid byte sequence for encoding "UTF8": 0x00`）で落ちていた。
    // 両方で、DB に触れる前の明示の例外（メッセージに contentHash と NUL を含む）で断る。
    // （識別子の NUL — tenantId など — は別の穴で、ここでは扱わない。）
    // -------------------------------------------------------------------
    it("contentHash に NUL (U+0000) を含む Memory は、明示の例外で断り、何も保存しない（穴 O-6-3）", async () => {
      const store = await createStore();
      const ctx: Ctx = { tenantId: "tenant-1" };
      const observation = await store.createObservation(
        ctx,
        buildNewObservationFixture({ tenantId: "tenant-1" }),
      );
      const bad = buildNewMemoryFixture({
        tenantId: "tenant-1",
        sourceObservationId: observation.id,
        extractorVersion: "v1",
        contentHash: "nul\u0000hash",
      });

      await expect(store.createMemory(ctx, bad)).rejects.toThrow(/contentHash.*NUL/);
      await expect(store.createMemoryWithOutbox(ctx, bad, ["embed"])).rejects.toThrow(
        /contentHash.*NUL/,
      );
      expect(await store.listBySourceObservation(ctx, observation.id, "v1")).toHaveLength(0);

      // 陽性対照: NUL を含まない contentHash は今までどおり保存できる。
      const ok = await store.createMemory(ctx, { ...bad, contentHash: "no-nul-hash" });
      expect(ok.contentHash).toBe("no-nul-hash");
    });

    // -------------------------------------------------------------------
    // ADR 0630: 書いたら読み戻したときに `MemorySchema` を通らなくなる `NewMemory` は、書き込みの口の入口で拒む。
    // 拒むときは何も書かない（冪等の既存の行が在っても拒む）。正しい値（境界のすぐ内側）は通り、読み戻すと
    // `MemorySchema` を通る。見る欄は `digest`・`contentHash`・`extractorVersion`・`claimKey`・`attributes`・`provenance`。
    // `subjectId`・`content`・`tags` の中身・日時・`strength`・`halfLifeHours`・列挙の欄は、ここの対象ではない。
    //
    // ⚠ 同じ形の表が `packages/core/src/__tests__/malformed-new-memory-cases.ts` にもある（core のテストは testkit を
    // import できない）。形を足すときは両方に足すこと。
    // ⚠ 外部の adapter にとっては、**この歯が新しく必須になった**（CHANGELOG の `[1.3.0]`（版は仮）の破壊的変更。CHANGELOG・ADR 0630）。
    // -------------------------------------------------------------------
    describe("読み戻すと MemorySchema を通らない NewMemory は、書き込みの口の入口で拒む（ADR 0630）", () => {
      type Case = {
        label: string;
        field: RegExp;
        over: (obs: string) => Partial<NewMemory>;
      };
      const inferred = (obs: string, over: Record<string, unknown>): Partial<NewMemory> => ({
        sourceObservationId: obs,
        provenance: {
          kind: "inferred",
          model: "m",
          promptVersion: "p",
          basis: { memoryIds: [], observationIds: [] },
          confidence: 0.5,
          ...over,
        } as never,
      });
      const stated = (obs: string, over: Record<string, unknown>): Partial<NewMemory> => ({
        sourceObservationId: obs,
        provenance: {
          kind: "stated",
          sourceObservationId: obs,
          at: "2026-01-01T00:00:00Z",
          ...over,
        } as never,
      });
      const MALFORMED: ReadonlyArray<Case> = [
        { label: "digest が空文字", field: /digest/, over: () => ({ digest: "" }) },
        { label: "contentHash が空文字", field: /contentHash/, over: () => ({ contentHash: "" }) },
        {
          label: "extractorVersion が空文字",
          field: /extractorVersion/,
          over: () => ({ extractorVersion: "" }),
        },
        {
          label: "claimKey.subject が空文字",
          field: /claimKey\.subject/,
          over: () => ({ claimKey: { subject: "", predicate: "p" } }),
        },
        {
          label: "claimKey.predicate が空文字",
          field: /claimKey\.predicate/,
          over: () => ({ claimKey: { subject: "s", predicate: "" } }),
        },
        {
          label: "claimKey が subject だけ",
          field: /claimKey\.predicate/,
          over: () => ({ claimKey: { subject: "s" } as never }),
        },
        {
          label: "claimKey が predicate だけ",
          field: /claimKey\.subject/,
          over: () => ({ claimKey: { predicate: "p" } as never }),
        },
        {
          label: "attributes の値が数",
          field: /attributes/,
          over: () => ({ attributes: { a: 1 } as never }),
        },
        {
          label: "attributes の値が入れ子のオブジェクト",
          field: /attributes/,
          over: () => ({ attributes: { a: { b: "c" } } as never }),
        },
        {
          label: "attributes の値が null",
          field: /attributes/,
          over: () => ({ attributes: { a: null } as never }),
        },
        {
          label: "provenance: stated で sourceObservationId・at が無い",
          field: /provenance\.sourceObservationId/,
          over: (obs) => ({ sourceObservationId: obs, provenance: { kind: "stated" } as never }),
        },
        {
          label: "provenance: stated で at が空文字",
          field: /provenance\.at/,
          over: (obs) => stated(obs, { at: "" }),
        },
        {
          label: "provenance: stated で speaker が空文字",
          field: /provenance\.speaker/,
          over: (obs) => stated(obs, { speaker: "" }),
        },
        {
          label: "provenance: inferred で confidence が 2",
          field: /provenance\.confidence/,
          over: (obs) => inferred(obs, { confidence: 2 }),
        },
        {
          label: "provenance: inferred で confidence が負",
          field: /provenance\.confidence/,
          over: (obs) => inferred(obs, { confidence: -0.01 }),
        },
        {
          label: "provenance: inferred で model が無い",
          field: /provenance\.model/,
          over: (obs) => inferred(obs, { model: undefined }),
        },
        {
          label: "provenance: inferred で basis.memoryIds に空文字",
          field: /provenance\.basis/,
          over: (obs) => inferred(obs, { basis: { memoryIds: [""], observationIds: [] } }),
        },
        {
          label: "provenance: consolidated で sources が空",
          field: /provenance\.sources/,
          over: () => ({ provenance: { kind: "consolidated", sources: [] } }),
        },
        {
          label: "provenance: reflected で sources に空文字",
          field: /provenance\.sources/,
          over: () => ({ provenance: { kind: "reflected", sources: [""] } }),
        },
        {
          label: "provenance: imported で batchId が空文字",
          field: /provenance\.batchId/,
          over: () => ({ provenance: { kind: "imported", batchId: "" } }),
        },
        {
          label: "provenance: imported で batchId が無い",
          field: /provenance\.batchId/,
          over: () => ({ provenance: { kind: "imported" } as never }),
        },
        // 変異試験（2026-10-06）で、欄の検査は残ったまま「その形だけ見逃す」変異が生き残った形（core の表と同じ）。
        {
          label: "provenance: stated で sourceObservationId が空文字",
          field: /provenance\.sourceObservationId/,
          over: (obs) => stated(obs, { sourceObservationId: "" }),
        },
        {
          label: "provenance: stated で at が無い",
          field: /provenance\.at/,
          over: (obs) => stated(obs, { at: undefined }),
        },
        {
          label: "provenance: inferred で confidence が NaN",
          field: /provenance\.confidence/,
          over: (obs) => inferred(obs, { confidence: Number.NaN }),
        },
        {
          label: "provenance: inferred で confidence が無い",
          field: /provenance\.confidence/,
          over: (obs) => inferred(obs, { confidence: undefined }),
        },
        {
          label: "provenance: inferred で model が空文字",
          field: /provenance\.model/,
          over: (obs) => inferred(obs, { model: "" }),
        },
        {
          label: "provenance: consolidated で model が空文字（ADR 0705）",
          field: /provenance\.model/,
          over: () => ({ provenance: { kind: "consolidated", sources: ["m1"], model: "" } }),
        },
        {
          label: "provenance: consolidated で respondedModel が空文字（ADR 0705）",
          field: /provenance\.respondedModel/,
          over: () => ({
            provenance: { kind: "consolidated", sources: ["m1"], respondedModel: "" },
          }),
        },
        {
          label: "provenance: reflected で model が空文字（ADR 0705）",
          field: /provenance\.model/,
          over: () => ({ provenance: { kind: "reflected", sources: ["m1"], model: "" } }),
        },
        {
          label: "provenance: reflected で respondedModel が空文字（ADR 0705）",
          field: /provenance\.respondedModel/,
          over: () => ({ provenance: { kind: "reflected", sources: ["m1"], respondedModel: "" } }),
        },
        {
          label: "provenance: inferred で respondedModel が空文字（ADR 0701）",
          field: /provenance\.respondedModel/,
          over: (obs) => inferred(obs, { respondedModel: "" }),
        },
        {
          label: "provenance: inferred で promptVersion が無い",
          field: /provenance\.promptVersion/,
          over: (obs) => inferred(obs, { promptVersion: undefined }),
        },
        {
          label: "provenance: inferred で basis.observationIds に空文字",
          field: /provenance\.basis/,
          over: (obs) => inferred(obs, { basis: { memoryIds: [], observationIds: [""] } }),
        },
        {
          label: "provenance: inferred で basis が無い",
          field: /provenance\.basis/,
          over: (obs) => inferred(obs, { basis: undefined }),
        },
        {
          label: "provenance: consolidated で sources に空文字",
          field: /provenance\.sources/,
          over: () => ({ provenance: { kind: "consolidated", sources: ["m1", ""] } }),
        },
        {
          label: "provenance: consolidated で sources が無い",
          field: /provenance\.sources/,
          over: () => ({ provenance: { kind: "consolidated" } as never }),
        },
        {
          label: "provenance: reflected で sources が配列でない",
          field: /provenance\.sources/,
          over: () => ({ provenance: { kind: "reflected", sources: "m1" } as never }),
        },
        {
          label: "provenance: inferred で confidence が文字列",
          field: /provenance\.confidence/,
          over: (obs) => inferred(obs, { confidence: "0.5" }),
        },
        {
          label: "provenance: inferred で promptVersion が空文字",
          field: /provenance\.promptVersion/,
          over: (obs) => inferred(obs, { promptVersion: "" }),
        },
        {
          label: "provenance: inferred で basis.memoryIds が無い",
          field: /provenance\.basis/,
          over: (obs) => inferred(obs, { basis: { observationIds: [] } }),
        },
        {
          label: "provenance: inferred で basis.observationIds が無い",
          field: /provenance\.basis/,
          over: (obs) => inferred(obs, { basis: { memoryIds: [] } }),
        },
        {
          label: "attributes が文字列",
          field: /attributes/,
          over: () => ({ attributes: "a" as never }),
        },
        {
          label: "attributes が配列",
          field: /attributes/,
          over: () => ({ attributes: ["a"] as never }),
        },
        {
          label: "attributes の値が真偽値",
          field: /attributes/,
          over: () => ({ attributes: { a: true } as never }),
        },
      ];
      const WELL_FORMED: ReadonlyArray<{
        label: string;
        over: (obs: string) => Partial<NewMemory>;
      }> = [
        { label: "extractorVersion が空でない", over: () => ({ extractorVersion: "v1" }) },
        { label: "extractorVersion が null", over: () => ({ extractorVersion: null }) },
        { label: "claimKey が無い（null）", over: () => ({ claimKey: null }) },
        { label: "claimKey が無い（undefined）", over: () => ({ claimKey: undefined }) },
        {
          label: "claimKey が1文字ずつ",
          over: () => ({ claimKey: { subject: "s", predicate: "p" } }),
        },
        { label: "attributes が空のオブジェクト", over: () => ({ attributes: {} }) },
        { label: "attributes が省略", over: () => ({ attributes: undefined }) },
        // `null` の `attributes` は「無い」として扱われ、`{}` で書かれる（ADR 0630 決定2）。
        { label: "attributes が null", over: () => ({ attributes: null as never }) },
        { label: "extractorVersion が省略", over: () => ({ extractorVersion: undefined }) },
        { label: "attributes の値が空文字", over: () => ({ attributes: { a: "" } }) },
        { label: "attributes が文字列だけ", over: () => ({ attributes: { a: "b", c: "d" } }) },
        { label: "digest が1文字", over: () => ({ digest: "d" }) },
        { label: "content が空文字（検査しない欄）", over: () => ({ content: "" }) },
        {
          label: "provenance: inferred で confidence が 0",
          over: (obs) => inferred(obs, { confidence: 0 }),
        },
        {
          label: "provenance: inferred で confidence が 1",
          over: (obs) => inferred(obs, { confidence: 1 }),
        },
        { label: "provenance: stated（speaker 無し）", over: (obs) => stated(obs, {}) },
        {
          label: "provenance: stated（speaker 有り）",
          over: (obs) => stated(obs, { speaker: "u" }),
        },
        {
          label: "provenance: consolidated で sources が1件",
          over: () => ({ provenance: { kind: "consolidated", sources: ["m1"] } }),
        },
        {
          label: "provenance: reflected で sources が無い",
          over: () => ({ provenance: { kind: "reflected" } }),
        },
        {
          label: "provenance: reflected で sources が空配列",
          over: () => ({ provenance: { kind: "reflected", sources: [] } }),
        },
        {
          label: "provenance: imported で batchId が1文字",
          over: () => ({ provenance: { kind: "imported", batchId: "b" } }),
        },
        // ADR 0630 の「拒みすぎない」側（独立確認の指摘）: 今は通る形。`MemorySchema` が拒まない形は、入口も拒まない（core の表と同じ）。
        {
          label: "claimKey が空白だけ（subject が半角空白・predicate がタブ）",
          over: () => ({ claimKey: { subject: " ", predicate: "\t" } }),
        },
        // 孤立サロゲートは保存時に U+FFFD へ置き換わる（ADR 0543）。ここは「拒まない」ことと、読み戻しが通ることだけ。
        {
          label: "claimKey に孤立サロゲートを含む",
          over: () => ({ claimKey: { subject: "a\uD800b", predicate: "p\uDC00q" } }),
        },
        // `MemorySchema.attributes` はキーの文字種を見ない。入力側 `AttributesSchema` のキーの決まりの外でも拒まない。
        { label: "attributes のキーが空文字", over: () => ({ attributes: { "": "v" } }) },
        { label: "attributes のキーに空白を含む", over: () => ({ attributes: { "a b": "v" } }) },
        { label: "attributes のキーに記号を含む", over: () => ({ attributes: { "a/b": "v" } }) },
        { label: "attributes のキーが非 ASCII", over: () => ({ attributes: { キー: "v" } }) },
        // `MemorySchema.provenance` は余分なキーを拒まない（zod の既定）。
        { label: "provenance: stated に余分なキー", over: (obs) => stated(obs, { extra: "x" }) },
        {
          label: "provenance: inferred に余分なキー",
          over: (obs) => inferred(obs, { extra: "x" }),
        },
        {
          label: "provenance: imported に余分なキー",
          over: () => ({ provenance: { kind: "imported", batchId: "b", extra: "x" } as never }),
        },
      ];

      const ctx: Ctx = { tenantId: "tenant-new-memory-shape" };
      type Write = (store: MemoryStore, input: NewMemory) => Promise<Memory>;
      const WRITES: Array<[string, Write]> = [
        ["createMemory", (store, input) => store.createMemory(ctx, input)],
        [
          "createMemoryWithOutbox",
          async (store, input) =>
            (await store.createMemoryWithOutbox(ctx, input, ["embed"])).memory,
        ],
      ];
      if (supportsSupersedeWithNewMemories) {
        WRITES.push([
          "supersedeWithNewMemories",
          async (store, input) =>
            (await store.supersedeWithNewMemories!(ctx, [{ input, jobKinds: ["embed"] }], []))
              .created[0]!.memory,
        ]);
      }

      const setup = async () => {
        const store = await createStore();
        const observation = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: ctx.tenantId }),
        );
        const obs = observation.id;
        const input = (over: Partial<NewMemory> = {}): NewMemory =>
          buildNewMemoryFixture({
            tenantId: ctx.tenantId,
            sourceObservationId: obs,
            extractorVersion: "v1",
            contentHash: "shape-h",
            tags: ["shape-tag"],
            ...over,
          });
        /** 書かれたものの写し（Memory とラベル）。 */
        const state = async (): Promise<string> =>
          JSON.stringify({
            memories: (await store.listBySourceObservationAllVersions(ctx, obs)).map((m) => m.id),
            labels: supportsLabels ? await store.listLabels!(ctx) : null,
          });
        return { store, obs, input, state };
      };

      describe.each(WRITES)("%s", (_method, write) => {
        it.each(MALFORMED.map((c) => [c.label, c] as const))(
          "%s は、欄を名指しした例外で拒み、何も書かない",
          async (_label, c) => {
            const { store, obs, input, state } = await setup();
            const before = await state();
            await expect(write(store, input(c.over(obs)))).rejects.toThrow(c.field);
            expect(await state()).toBe(before);
          },
        );

        it.each(MALFORMED.map((c) => [c.label, c] as const))(
          "%s は、冪等の既存の行が在っても拒む",
          async (_label, c) => {
            const { store, obs, input, state } = await setup();
            await write(store, input());
            const before = await state();
            await expect(write(store, input(c.over(obs)))).rejects.toThrow(c.field);
            expect(await state()).toBe(before);
          },
        );

        it.each(WELL_FORMED.map((c) => [c.label, c] as const))(
          "%s は通り、読み戻した Memory は MemorySchema を通る",
          async (_label, c) => {
            const { store, obs, input } = await setup();
            const memory = await write(store, input(c.over(obs)));
            expect(MemorySchema.safeParse(memory).success).toBe(true);
            const read = await store.get(ctx, memory.id);
            expect(MemorySchema.safeParse(read).success).toBe(true);
          },
        );
      });

      if (supportsSupersedeWithNewMemories) {
        it("supersedeWithNewMemories: news の2件目が壊れていたら、1件目の Memory・ラベルも書かない", async () => {
          const { store, input, state } = await setup();
          const before = await state();
          await expect(
            store.supersedeWithNewMemories!(
              ctx,
              [
                {
                  input: input({ contentHash: "first", tags: ["only-first"] }),
                  jobKinds: ["embed"],
                },
                { input: input({ contentHash: "second", digest: "" }), jobKinds: ["embed"] },
              ],
              [],
            ),
          ).rejects.toThrow(/digest/);
          expect(await state()).toBe(before);
        });

        // 変異試験（2026-10-06）: 「先頭と末尾だけ検査する」変異が、3実装すべてで生き残った。途中の要素も検査する。
        it("supersedeWithNewMemories: news の真ん中（3件中の2件目）が壊れていても、前後の Memory・ラベルも書かない", async () => {
          const { store, input, state } = await setup();
          const before = await state();
          await expect(
            store.supersedeWithNewMemories!(
              ctx,
              [
                {
                  input: input({ contentHash: "first", tags: ["only-first"] }),
                  jobKinds: ["embed"],
                },
                { input: input({ contentHash: "middle", digest: "" }), jobKinds: ["embed"] },
                {
                  input: input({ contentHash: "last", tags: ["only-last"] }),
                  jobKinds: ["embed"],
                },
              ],
              [],
            ),
          ).rejects.toThrow(/digest/);
          expect(await state()).toBe(before);
        });
      }

      if (supportsSupersedeWithNewMemories) {
        // 例外の順（ADR 0630）: 壊れた news と存在しない supersede 対象が同時にあれば、壊れた値の例外が先。
        it("supersedeWithNewMemories: 壊れた news と存在しない対象が同時なら、壊れた値の例外（is malformed）が先に出る", async () => {
          const { store, input, state } = await setup();
          const before = await state();
          const outcome = await store.supersedeWithNewMemories!(
            ctx,
            [{ input: input({ digest: "" }), jobKinds: ["embed"] }],
            [
              {
                id: NONEXISTENT_MEMORY_ID,
                supersededByIndex: 0,
                event: {
                  tenantId: ctx.tenantId,
                  memoryId: NONEXISTENT_MEMORY_ID,
                  kind: "superseded",
                  actor: { type: "system" },
                  digestSnapshot: "d",
                  sizeBeforeBytes: null,
                  meta: { reason: "conformance-test" },
                },
              },
            ],
          ).then(
            () => null,
            (err: unknown) => err,
          );
          expect(String(outcome)).toMatch(/digest is malformed/);
          expect(String(outcome)).not.toMatch(NOT_FOUND_ERROR_MESSAGE);
          expect(await state()).toBe(before);
        });
      }

      it("範囲外の欄は拒まない: subjectId の空文字は、この検査の対象ではない（別の担当）", async () => {
        const { store, input } = await setup();
        // `subjectId: ""` が書けるか・拒まれるかは、この歯が決めない。**この検査の message で拒まれないこと**だけを見る。
        const outcome = await store.createMemory(ctx, input({ subjectId: "" })).then(
          () => null,
          (err: unknown) => err,
        );
        expect(String(outcome)).not.toMatch(/is malformed/);
      });
    });

    // -------------------------------------------------------------------
    // 保存の形で区別できない識別子は、入口で断る（ADR 0423）
    // -------------------------------------------------------------------

    describe("識別子の文字の扱い", () => {
      /** `createRecall` の最小の入力（`advanceActivityClock` だけを差し替える）。 */
      const recallRecordFor = (
        tenantId: string,
        overrides: Partial<NewRecallRecord> = {},
      ): NewRecallRecord => ({
        tenantId,
        subjectId: null,
        query: { text: "fixture" },
        budget: null,
        omitted: [],
        usage: {
          chars: 0,
          estimatedTokens: 0,
          counter: "heuristic" as const,
          byTier: { full: 0, digest: 0, index: 0 },
          indexChars: 0,
        },
        indexBand: { groups: [], totalInScope: 0, countKind: "exact" as const },
        explain: { stages: [] },
        returnedMemories: [],
        ...overrides,
      });

      // ADR 0437 決定2: `createRecall` の `advanceActivityClock.subjectId`（書き込む先の subject のカウンタ）も
      // 識別子の検査の内側に置く。
      for (const [label, value] of MALFORMED_IDENTIFIER_CASES) {
        it(`${label}を含む createRecall の advanceActivityClock.subjectId は、書く前に断る`, async () => {
          const store = await createStore();
          const ctx: Ctx = { tenantId: "tenant-wf-recall" };
          await expectMalformedIdentifierRejection(
            store.createRecall(
              ctx,
              recallRecordFor(ctx.tenantId, {
                advanceActivityClock: { scope: "subject", subjectId: value },
              }),
            ),
            `${label} / createRecall の advanceActivityClock.subjectId`,
            value,
          );
        });
      }

      it("createRecall の advanceActivityClock.subjectId が対をなすサロゲート（絵文字）でも、断らない（陽性対照、ADR 0437）", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-wf-recall-ok" };
        const id = await store.createRecall(
          ctx,
          recallRecordFor(ctx.tenantId, {
            advanceActivityClock: { scope: "subject", subjectId: WELL_FORMED_NON_BMP_IDENTIFIER },
          }),
        );
        expect(typeof id).toBe("string");
      });

      for (const [label, value] of MALFORMED_IDENTIFIER_CASES) {
        it(`${label}を含む識別子は、書き込みも読み出しも断る`, async () => {
          const store = await createStore();
          const ok: Ctx = { tenantId: "tenant-wf" };
          const cases: Array<[string, () => Promise<unknown>]> = [
            [
              "createObservation の ctx.tenantId",
              () =>
                store.createObservation(
                  { tenantId: value },
                  buildNewObservationFixture({ tenantId: value }),
                ),
            ],
            [
              "createObservation の ctx.subjectId",
              () =>
                store.createObservation(
                  { tenantId: ok.tenantId, subjectId: value },
                  buildNewObservationFixture({ tenantId: ok.tenantId }),
                ),
            ],
            [
              "createObservation の input.subjectId",
              () =>
                store.createObservation(
                  ok,
                  buildNewObservationFixture({ tenantId: ok.tenantId, subjectId: value }),
                ),
            ],
            [
              "createObservation の input.externalId",
              () =>
                store.createObservation(
                  ok,
                  buildNewObservationFixture({ tenantId: ok.tenantId, externalId: value }),
                ),
            ],
            [
              "createObservationWithOutbox の input.externalId",
              () =>
                store.createObservationWithOutbox(
                  ok,
                  buildNewObservationFixture({ tenantId: ok.tenantId, externalId: value }),
                  [],
                ),
            ],
            [
              "createObservationWithOutbox の ctx.tenantId",
              () =>
                store.createObservationWithOutbox(
                  { tenantId: value },
                  buildNewObservationFixture({ tenantId: value }),
                  [],
                ),
            ],
            [
              "createMemory の input.subjectId",
              () =>
                store.createMemory(
                  ok,
                  buildNewMemoryFixture({
                    tenantId: ok.tenantId,
                    subjectId: value,
                    contentHash: "wf-subject",
                  }),
                ),
            ],
            [
              "createMemory の ctx.tenantId",
              () =>
                store.createMemory(
                  { tenantId: value },
                  buildNewMemoryFixture({ tenantId: value, contentHash: "wf-tenant" }),
                ),
            ],
            ["get の ctx.tenantId", () => store.get({ tenantId: value }, NONEXISTENT_MEMORY_ID)],
            [
              "get の ctx.subjectId",
              () => store.get({ tenantId: ok.tenantId, subjectId: value }, NONEXISTENT_MEMORY_ID),
            ],
            [
              "getObservation の ctx.tenantId",
              () => store.getObservation({ tenantId: value }, NONEXISTENT_MEMORY_ID),
            ],
          ];
          for (const [where, call] of cases) {
            await expectMalformedIdentifierRejection(call(), `${label} / ${where}`, value);
          }
        });
      }

      it("対をなすサロゲート（BMP の外の文字）を含む識別子は受け付け、そのまま読み返せる", async () => {
        const store = await createStore();
        const value = WELL_FORMED_NON_BMP_IDENTIFIER;
        const ctx: Ctx = { tenantId: value, subjectId: value };
        const { observation, created } = await store.createObservationWithOutbox(
          ctx,
          buildNewObservationFixture({ tenantId: value, subjectId: value, externalId: value }),
          [],
        );
        expect(created).toBe(true);
        expect(observation.tenantId).toBe(value);
        expect(observation.subjectId).toBe(value);
        expect(observation.externalId).toBe(value);
      });

      it("断られた書き込みは、何も残さない", async () => {
        const store = await createStore();
        const ctx: Ctx = { tenantId: "tenant-wf-nothing" };
        await expect(
          store.createObservation(
            ctx,
            buildNewObservationFixture({ tenantId: ctx.tenantId, externalId: "x\uD800" }),
          ),
        ).rejects.toThrow();
        const fresh = await store.createObservation(
          ctx,
          buildNewObservationFixture({ tenantId: ctx.tenantId, externalId: "x�" }),
        );
        expect(fresh.externalId).toBe("x�");
      });
    });
  });
}
