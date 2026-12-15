# ADR 0712: `purge()` は、その記憶の監査ログの要旨の写し（`memory_events.digest_snapshot`）も消す——行は残す

- **状態**: 採用 (2026-12)
- **日付**: 2026-12-16

出所の区別: 【現物】は読んだコード・文書、【実測】は手元で走らせた結果、【判断】は担い手（Claude Code）の判断。「purge で `digest_snapshot` も消す」「既に残っている分は遡って消さない」は**依頼者の決定**である（依頼者がオーナー本人かどうかは、この ADR を書いた担い手は確かめていない。[ADR 0220](./0220-issue-comment-author-does-not-distinguish-owner-from-agent.md)）。

**⚠ この ADR の番号は仮である。** マージの直前に `node scripts/adr-renumber.mjs` が確定する（[ADR 0179](./0179-adr-number-assigned-at-merge.md)）。

## 文脈

- 【現物】mnemora を使うアプリ（キャラクターと会話する Web アプリ）は、利用者が記憶を1件消す・関係を初期化する・キャラクターを消すとき、どれも `Runtime.forget` → `Runtime.purge` を呼ぶ。`purge` の後も、その記憶の `memory_events` の行（`created`・`forgotten`・`purged` など）の `digest_snapshot` に、消した記憶の要旨がそのまま残っていた。
- 【現物】これは不具合ではなく、[ADR 0375](./0375-purge-scope-widened.md) 決定4「(b) 残る」表が**意図して残す**と決めていた。理由は「digest のスナップショットは、`purged`/`forgotten` イベントが『何を forget/purge したか』を後から追跡可能にするための唯一の記録であり、これを消すと監査ログ自体の目的（『消えたことが見える』）が成立しなくなる」。`Runtime.purge` は `purged` イベントにも上書き**前**の digest を渡していた（[ADR 0124](./0124-purge-physical-delete.md) 決定4）。
- 依頼者は「消した記憶の要旨が DB に残るのは、利用者の期待に反する」として、purge で `digest_snapshot` も一緒に消すと決めた。監査ログの行そのものを残すか消すかは、設計を読んで担い手が選ぶよう任された。

## 何を決めたか

1. **`MemoryStore.purgeMemory?` の約束を広げる。**CAS が通った同じ書き込みの中で:
   - 積む `purged` イベントの `digestSnapshot` は、渡された `event.digestSnapshot` によらず `null` で保存する。
   - このテナントのこの Memory の、既存の `memory_events` の行の `digestSnapshot` をすべて `null` にする。
   - 他の Memory の行・他のテナントの行には触れない。CAS が弾かれれば、これも一切起きない。
2. **`Runtime.purge` は `purged` イベントの `digestSnapshot` に `null` を渡す。**`purgeMemory` を自前で持つ adapter が渡された値をそのまま書く実装でも、`purged` の行に新しく写しが残らないようにするため（既存の行を消すのは adapter の約束であり、conformance suite が縛る）。
3. **【判断】監査ログの行は残す。消すのは `digest_snapshot` の列だけ。**理由:
   - 監査ログの目的は「何が起きたか」が後から見えること——`docs/memory-model.md` §9 は記録項目を tenant_id / memory_id / kind / at / actor / digest のスナップショット / 直前のサイズに限り、「消えたことが見える」性質を保持期間の掃除（`events_purged`）にまで一貫させている。行を消すと、「いつ誰が forget し、いつ purge したか」そのものが消え、**消したことが見えなくなる**。要旨の写しは「何が」を digest で語る列であり、利用者が消したいのはこちらである。
   - `purged` イベントは「同じ Memory につき高々1件」が冪等性の約束であり（ADR 0124 決定2）、行が残ることを前提にした読み手が在る——`restoreSuperseded` の下見は `superseded` 行の `meta.reason` を読む（`docs/memory-model.md` §9 の Issue #821 の追記）。行を消すと、これらの読み手の前提が別の理由で崩れる。
   - 行を消す口は、保持期間の掃除（`purgeExpiredEvents`）とテナント丸ごとの消去（`eraseTenant`）として既に別に在る。1件の purge にまで行の削除を持たせると、「監査ログは型に `delete` を持たない」（§9「alteroid から採る担保の作り方」）からさらに遠ざかる。列を1つ伏せるだけなら、行の在り方（追記専用で、行が増えも減りもしない）は保てる。
   - `meta`（`reason`・`note`・`previousStatus` など）は書き換えない。claim key の検出が `meta.note` に残す claimKey は、残すと約束済み（[ADR 0698](./0698-owner-decisions-purge-scope-retention-tick-limit-rule-name.md)）であり、この ADR はその約束に触れない。
4. **【判断】`null` にする（トゥームストーン文字列で上書きしない）。**列は元々 nullable で、「記録時点の digest」以外の値を書くと記録を偽ることになる。purge されたかどうかは `memories.purged_at` と `purged` イベントで分かる。
5. **遡って消さない（依頼者の決定）。**この約束より前の版で purge した記憶の監査ログに残った写しは、そのままにする。migration は足さない。`scrubPurged`（`already_purged` の後始末。ADR 0437）にも足さない——足すと、アプリが purge 済みの記憶に purge を呼び直したときに遡って消えることになり、決定に反する。

## 採らなかった案

1. **監査ログの行ごと消す。**決定3の理由で却下。
2. **`digest_snapshot` に `"[purged]"` を書く。**決定4の理由で却下。
3. **`forget()` の時点で写しを消す。**`forget` は可逆な論理削除で（`restoreArchived` などの戻す経路の監査に要旨が要りうる）、利用者の「消す」は `forget` → `purge` の2段で表される（ADR 0124 決定1）。物理削除の側だけで消す。
4. **`EventStore` に更新の口を足して `Runtime.purge` から呼ぶ。**`EventStore` は `append`/`list`/`get` だけを持つ設計（§9）を崩す。`purgeMemory` の同じトランザクションの中で行うほうが、「片方だけ起きる」も作らない。

## 引き受けた負債

1. **purge の後、監査ログからは「何を」消したかを digest で読めない。**ADR 0375 が「唯一の記録」と書いた用途（何を forget/purge したかの追跡）は失われる。残るのは `memory_id`・`kind`・`at`・`seq`・`actor`・`meta` である。
2. **既に残っている写しは残る**（決定5）。
3. **`createMemoriesWithOutboxAndEvents` を持たない adapter では、`observe()` の途中で forget → purge された記憶の `created` イベントが purge の**後**に積まれ、その写しは残りうる**（`docs/memory-model.md` §9 の Issue #1234 の追記）。`@mnemora/postgres` と testkit の fixture はその口を持つので、この窓は無い。
4. **`EventStore.append` を呼び手が直に使い、purge 済みの記憶に写し付きのイベントを積むことは止めない。**
5. **他の記憶の要旨に、消した記憶の内容が混じっている場合（`consolidate`/`reflect` の統合先など）は対象外。**写しは `memory_id` ごとに伏せる。
6. **conformance suite を厳しくしたので、破壊的変更として数える**（`docs/migration-v1.md` の数え方の規律）。

## 歯

- `packages/testkit/src/memory-store-conformance.ts`（`supportsPurgeMemory` の枝）:
  - 「purgeMemory は、その記憶の監査イベントの digestSnapshot をすべて消し、行は残す」——呼び出し側が元の digest を渡しても `null`。`forgotten` の行の `meta` も残る。
  - 「purgeMemory は、他の記憶の監査イベントの digestSnapshot を消さない」——同じテナントの残す記憶・forget しただけの記憶・別テナントの記憶。
  - 既存の「purgeMemory は forgotten な Memory の…purged イベントを積む」の `eventDigestSnapshot` の期待を `null` にした。
- `packages/postgres/src/__tests__/purge-erases-digest-snapshot.postgres.test.ts`（新規。testkit の InMemory と Postgres の両方）: `observe()` で作った記憶を、アプリの3つの「消す」と同じ呼び方（1件・まとめて・テナントをまたいで）で forget → purge し、`created`・`forgotten`・`purged` の行が残って写しが無いこと（Postgres は `memory_events` を SQL で直に数える）。別の `describe` で、消していない記憶の写しが残ること。
- `packages/core/src/__tests__/purge.test.ts`: core の Fake で同じ2点。既存の「digestSnapshot は上書き前の digest」の歯は、`null` を縛る形に書き換えた。
- `packages/postgres/src/__tests__/purge-memory-writes-only-target.postgres.test.ts`: `purged` イベントの `digest_snapshot` の期待を `null` にした。

## 確かめたこと・確かめていないこと

PR の本文に書く（試験の結果と陽性対照）。
