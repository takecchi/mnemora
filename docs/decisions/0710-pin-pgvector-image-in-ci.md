# ADR 0710: CI と docker-compose の pgvector イメージを、版を固定したタグ（`0.8.7-pg17`）で引く

- **状態**: 採用 (2026-12)
- **日付**: 2026-12-11

出所の区別: 【現物】は読んだコード・文書・ログ、【実測】は手元で走らせた結果、【判断】は担い手（Claude Code）の判断。版を固定すること・固定先を「落ちる前に通っていた 0.8 系の具体的なタグ」にすること・1.0 への追従を別にすることは、依頼者（オーナー）の指示である。

**⚠ この ADR の番号は仮である。** マージの直前に `node scripts/adr-renumber.mjs` が確定する（[ADR 0179](./0179-adr-number-assigned-at-merge.md)）。

## 文脈

- 【現物】`.github/workflows/ci.yml` の 15 か所の `services.postgres` と `docker-compose.yml` は、`pgvector/pgvector:pg17`（版の無いタグ）を引いていた。
- 【現物】pgvector 1.0.0 が 2026-12-08 に出た。上流の CHANGELOG に「Enabled iterative index scans by default for HNSW」とある。Docker Hub の `pg17` は 2026-12-08 から `1.0.0-pg17` と同じ digest（`sha256:5b07d56d…`）を指す。
- 【現物】それ以後、コードを変えていない既存の歯が、`packages/postgres` の UTF8・SQL_ASCII の両脚で赤くなった（PR #2128 の run 48649475350）:
  - `vector-store-iterative-scan.postgres.test.ts`（`expected 'strict_order' to be 'off'`）
  - `count-over-window.test.ts`（`expected 3000 to be less than 3000`）
- 【現物】main の最後の緑（2026-11-11、run 42980104008）の `packages/postgres` ジョブは `pgvector/pgvector:pg17` を digest `sha256:7d0a4146…` で引いていた。この digest の amd64 イメージの設定（レジストリから GET で読んだ）には、`ADD https://github.com/pgvector/pgvector.git#v0.8.7` と `PG_VERSION=17.11-1.pgdg12+2`（bookworm）がある。**落ちる前に通っていたのは pgvector 0.8.7 である。**
- 【現物】いまの `0.8.7-pg17` タグは 2026-11-12 に作り直された digest（`sha256:b513c485…`）を指し、11-11 の digest とは違う。pgvector の版（0.8.7）と土台（bookworm の PG 17）は同じで、違うのは作り直しの時点である。

## 何を決めたか【判断】

1. **`ci.yml` の 15 か所と `docker-compose.yml` を `pgvector/pgvector:0.8.7-pg17` にする。**digest では固定しない。固定の目的は「pgvector の版が黙って変わらないこと」であり、タグの名前で版が読めるほうが、上げるときの差分が分かりやすい。11-11 の digest は、いまはどのタグにも付いていないので、いずれ消えうる。
2. **歯 `scripts/__tests__/ci-yml-pgvector-pinned.test.mjs` を足す。**`ci.yml` と `docker-compose.yml` の `image: pgvector/pgvector:<tag>` がどれも `x.y.z-pgNN` の形であり、全部が同じ定数 `PINNED_TAG` と等しいことを確かめる。版を上げるときは、この定数と各ファイルを同じ PR で書き換える。
3. **既存の歯の、イメージの文字列への依存を外すか書き換える。**
   - `ci-yml-postgres-regime-wiring.test.mjs`: services ブロックの拾い方を「`image: pgvector/pgvector:` の任意のタグ」にした。このテストの関心は regime の宣言で、版は上の歯が見る。
   - `ci-yml-association-wiring.test.mjs`: identifier-probes と同じ値であることを確かめる文字列を新しいタグにした。
   - `postgres-auth-parity.test.mjs` の合成入力（`pg17` / `pg16`）は純関数の試験の材料なので、変えない。
4. **pgvector 1.0 への追従はこの PR ではしない。**本番の DB の pgvector の版が分かってから、別の PR で行う。そのとき、上の2件の歯が 1.0 の既定（iterative scan が有効）に合わせて書き換えの対象になる。

## 歯の確かめ方

- 【実測】関係する6ファイル（新しい歯・regime・auth-parity・association・consolidation・lexical-regime-summary）: 104/104 通過。
- 【実測】変異試験: `ci.yml` の `postgres` ジョブ（116 行目）だけを `pgvector/pgvector:pg17` に戻すと、新しい歯の2件が赤になった（`[{ line: 116, tag: 'pg17' }]`）。既存の歯（regime・auth-parity）は緑のままだった——`postgres` ジョブは matrix なので auth-parity の対象外であり、この変異を拾うのは新しい歯だけである。cp で退避したファイルから戻し、緑に戻った。

## 確かめていないこと

- **11-11 の digest そのものではなく、11-12 に作り直された `0.8.7-pg17` で CI が緑になることは、この PR の CI で初めて確かめる。**
- 本番（mnemora を使うアプリ）の DB の pgvector の版。
- `docs/decisions` の過去の ADR が「CI は `pgvector/pgvector:pg17`」と書いている箇所は、その時点の記録として書き換えない。
