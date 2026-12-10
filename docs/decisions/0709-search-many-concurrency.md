# ADR 0709: `PostgresVectorStore` の `searchMany` を、任意の設定でアンカーごとの接続に分けて並べる（`searchManyConcurrency`）

- **状態**: 採用 (2026-12)
- **日付**: 2026-12-11

**動機は、mnemora を使うアプリ（同じオーナーの virchamate）の本番の計測である。**返事の最初の字が出るまでの道の上で、`recall()` の連想枠（段3.5）が p50 約 320 ms を占めていた（virchamate の計測。下の「文脈」）。変えるのは待ち時間だけで、思い出す記憶は変えない、という条件は依頼者（オーナー）の指示である。形の選び方は担い手（Claude Code）の判断。

**⚠ この ADR の番号は仮である。** マージの直前に `node scripts/adr-renumber.mjs` が確定する（[ADR 0179](./0179-adr-number-assigned-at-merge.md)）。

## 文脈

- 連想枠は、段2で引けた上位の記憶（アンカー、既定 3 件。`DEFAULT_ASSOCIATION_ANCHOR_COUNT`）の埋め込みをクエリにして、ANN 検索をアンカーごとに1回ずつ走らせる。`PostgresVectorStore.searchMany` は、それを1本のトランザクションの1文（`VALUES` × `CROSS JOIN LATERAL`）に束ねる（[ADR 0151](./0151-recall-association-unprompted.md)・[ADR 0362](./0362-searchmany-lateral-forces-memories-primary-key-lookup.md)）。
- 束ねると往復は1回で済むが、**`LATERAL` は行ごとに順に評価されるので、DB の中ではアンカーの数だけ ANN 検索が直列に走る。**
- virchamate の本番（2026-12-10、`reply_stage_timings_daily` の `materials_memory_recall_main_*`。mnemora の側では測っていない）: 主の ANN 検索 p50 223 ms、連想枠（`getVectors` と `searchMany` の和）p50 320 ms。
- 【実測】手元の Postgres 17 + pgvector 0.8.0、20,000 行・1536 次元・アンカー 3・k'=96（`packages/postgres/src/bench/search-many-concurrency-bench.ts`）:

  | 形 | `searchMany` 1回の p50 | p90 | 同時に借りた接続 | DB の実行時間の合計（1回あたり） | 文の数（1回あたり） |
  |---|---|---|---|---|---|
  | 1本に束ねる（従来） | 37.3 ms | 44.9 ms | 1 | 32.2 ms | 4 |
  | 3本に分けて並べる | 17.7 ms | 20.4 ms | 3 | 34.8 ms | 12 |

  30 回の繰り返しで、2つの形の結果（key ごとの記憶の id・順・距離）は 30/30 一致した。DB の実行時間は `pg_stat_statements` の `total_exec_time` の差で測った。

## 何を決めたか【判断】

1. **`PostgresVectorStore` のコンストラクタに任意の第2引数 `{ searchManyConcurrency?: number }` を足す。**既定は `1` で、従来とまったく同じ（1本のトランザクションに束ねる）。
2. **2以上なら、`searchMany` は重複を除いたクエリを、順序を保ったまま連続した塊に分け、塊ごとに別のトランザクション（`withRelaxedOrderScan`）で同時に流す。**分ける数は、この値・クエリの数・プールの `max`（`db.$client.options.max` が読めるとき）の小さい方。1つのクエリは必ず1つの塊にだけ入り、結果は従来どおり全体の通し番号でそのクエリの key へ引き直すので、**各 key の結果（集合・順序）と `Map` の並びは変わらない。**
3. **既定は変えない。**同時に借りる接続が増えることは、プールの大きさと接続の張り直しの費用を知っている呼び出し側が選ぶ。
4. 値は正の整数に限る。型が違えば `TypeError`、範囲が違えば `RangeError`（[ADR 0525](./0525-config-error-types-align-with-provider.md)）。

## 歯

`packages/postgres/src/__tests__/search-many-concurrency.postgres.test.ts`:

- `recall()` を、既定の store と `searchManyConcurrency: 3` の store とで、同じデータ・同じ 12 本のクエリに対して呼び、返った記憶の列（ラベル・`retrievedVia`・`associationOf`）が完全に一致する。連想枠から記憶が実際に来ていることも確かめる（空回りしない）。
- 陽性対照: `searchMany` の結果を key の間でずらした store では、同じ比べ方がトレースの違いを捕まえる。
- `searchMany` を直接、重複した key・距離の同点・ゼロベクトルを含むクエリで呼び、`searchManyConcurrency` 2・3・5・64 の結果が既定と完全に一致する。
- 同時に借りる接続の最大が、既定で 1、3 で 3、プールの `max: 2` では 2。
- 変異試験: 並べた経路で塊ごとの行の並びを逆にすると、`searchMany` を直接比べる歯が赤になり、戻すと緑に戻った。⚠ この変異では `recall()` を比べる歯は緑のままだった——段3.5 は連想の候補をアンカーとの類似度で並べ直す（安定ソート）ので、`searchMany` の中の順序の崩れは同点の間にしか現れない。`recall()` の側の崩れを捕まえることは、上の陽性対照（key の取り違え）で示している。

## 互換性

- 型の上では、`PostgresVectorStore` のコンストラクタに任意の引数が増え、型 `PostgresVectorStoreOptions` が公開に増える。既存の呼び出し（`new PostgresVectorStore(db)`）はそのまま通る。破壊的変更ではない。
- 既定の振る舞いは変わらない。

## 引き受けた負債

- **同時に借りる接続が、`recall()` 1回あたり最大でこの値まで増える。**プールが小さく、同時の `recall()` が多いと、接続待ちの列が伸びる。`connectionTimeoutMillis` を設定したプールでは、待ちが長いと接続の取得で失敗しうる（`max` で頭打ちにするのは1回の `searchMany` の中だけで、他の呼び出しが借りている数は見ていない）。
- **DB の仕事は減らない。**文の数は塊の数だけ増え（1塊あたり BEGIN・SET LOCAL・SELECT・COMMIT）、実行時間の合計は手元で +8%（32.2 → 34.8 ms）だった。待ち時間が縮むのは、同じ仕事を同時に流すからである。
- **塊ごとに別のスナップショットを見る。**書き込みと同時に走ると、塊の間で見える行が違いうる。`VectorStore.searchMany?` の契約は「`search()` を単独で呼んだ場合と同じ」であり、`search()` を個別に呼べばもともと別のスナップショットなので、契約の内側である。
- 接続を新しく張ると、その費用（virchamate の本番で、1通あたり平均 2.25 本の張り直しに合計の中央値約 44 ms という観測がある）が待ち時間に乗る。プールの `min` を合わせておかないと、縮む分を食う。
- `VectorStore.searchMany?` の doc の「1回の往復に束ねて返す」は、この設定を2以上にしたときには文字どおりではなくなる。契約の本体（結果の一致）は変わらないので、doc は直していない。

## 採らなかった案

- **core の段3.5 で `search()` をアンカーごとに `Promise.all` で並べる。**どの adapter にも効くが、プールを知らない core が接続の数を決めることになり、`searchMany` を持つ adapter の往復をまとめる利点も捨てる。
- **既定を2以上にする。**利用者の接続の数を黙って増やす。
- **Postgres の並列クエリに任せる。**`LATERAL` の中の索引スキャンは並列化されない。
- **アンカーの数を減らす・連想枠を切る。**思い出す記憶が変わる。この ADR の条件（記憶を変えない）の外。

## 確かめていないこと

- 本番の規模・データ分布・ネットワークでの効き。手元は乱数のベクトルで、往復の遅れはほぼ 0 である。virchamate の本番で縮む量は、測ってから確かめる。
- 同時の `recall()` が多いときの接続待ち。

## これが覆るとしたら

- 本番で、接続待ちや DB の負荷の増え方が、縮んだ待ち時間に見合わないと分かったとき。
- `searchMany` を1文のまま DB の中で並べられる手段（pgvector の側の変化など）が出てきたとき。
