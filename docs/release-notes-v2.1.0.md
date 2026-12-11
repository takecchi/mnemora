# `v2.1.0` の Release 本文（草稿）

**担い手（Claude Code）が CHANGELOG から起こした草稿。オーナーが書いたものではない。**この回は、オーナーが Release の作成（版の決定を含む）を担い手に任せた（2026-12-11、マネージャー経由の指示）。

⛔ **この文書は Release を作る手順ではない。「Release を作るときに GitHub の本文へ貼るテキスト」の草稿である。**

| | |
|---|---|
| **正はどれか** | ⛔ **この草稿ではない。**変更の一覧と根拠の PR/Issue/ADR は [`CHANGELOG.md`](../CHANGELOG.md) の `## [2.1.0]` 節（**`v2.0.0`（`c65b1aed`）… `1fc177f5`** を数えたもの）が正。破壊的変更の有無は [`migration-v1.md`](./migration-v1.md) の「🔴 破壊的変更（v2.0.0 → v2.1.0）」が正。 |
| **なぜ複製するか** | Release 本文を読むのは repo の外に居る採用者であり、リンクだけでは伝わらない。⟹ 複製を許す代わりに、この表を必ず添える |

🔴 **⛔ この草稿に、`v2.1.0` の変更の総件数を書かないこと**（[ADR 0234](./decisions/0234-bake-no-numbers-into-tools-and-artifacts.md)）。

## 貼る前に確かめること

1. **CHANGELOG `[2.1.0]` 節が数えた範囲の末尾が、まだ `1fc177f5` か。**`git log --oneline 1fc177f5..origin/main` で当日引き直すこと。この草稿の PR 自身（docs だけ）より後に出荷される PR が入っていたら、その分だけ漏れがある。
2. **migration が増えていないか。**`git diff --name-only v2.0.0 <tag を打つ sha> -- packages/postgres/migrations` が空であること。
3. **`v2.0.0` より新しい Release が切られていないか。**`gh release list --limit 5`・`git tag -l "v*"`。
4. **CHANGELOG の見出しの日付が、Release を作る日と同じか。**違えば `## [2.1.0] - YYYY-MM-DD` を直してから出す。

## 草稿（ここから下を貼る）

> ## mnemora v2.1.0
>
> この版は **`v2.0.0`** からの差分です。変更の一覧とそれぞれの根拠 PR/ADR は [CHANGELOG.md](https://github.com/takecchi/mnemora/blob/main/CHANGELOG.md) の `[2.1.0]` 節が正です。
>
> **破壊的変更・既定の変更・DB マイグレーションはありません。**`v2.0.0` からそのまま上げられます。
>
> ### 新機能
>
> - **`@mnemora/postgres`: 連想枠の検索を、アンカーごとに別の接続で並べられるようになりました**（`searchManyConcurrency`、[ADR 0709](https://github.com/takecchi/mnemora/blob/main/docs/decisions/0709-search-many-concurrency.md)）。`new PostgresVectorStore(client.db, { searchManyConcurrency: 3 })` とすると、`searchMany`（連想枠がアンカーごとの ANN 検索を束ねる口）を最大3つの塊に分け、塊ごとに別のトランザクションで同時に流します。**既定は `1` で、これまでと同じです。返す結果（id と順）は変わりません。**変わるのは待ち時間と、同時に借りる接続の数（最大でこの値。プールの `max` を超えては分けません）です。手元の測定（20,000行・1536次元・アンカー3）では、`searchMany` 1回の p50 が 37.3 ms → 17.7 ms でした。本番の規模での効きは測っていません。詳しくは [`packages/postgres/README.md`](https://github.com/takecchi/mnemora/blob/main/packages/postgres/README.md) を見てください。
>
> ほかの変更の全体は [CHANGELOG.md](https://github.com/takecchi/mnemora/blob/main/CHANGELOG.md) の `[2.1.0]` 節を見てください。
