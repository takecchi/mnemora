-- 0036_embedding_storage_main.sql
--
-- ADR 0713: 埋め込みのテーブル（`memory_embeddings_<space>`）の `tenant_id`・`embedding`・`model` を
-- STORAGE MAIN にする（行の中に置く）。既定（pgvector の vector 型は EXTERNAL）では 1,536 次元の `embedding`（約 6KB）が TOAST に
-- 外出しされ、`search()`/`searchMany()` の全件比較が1行ごとに TOAST を読みに行く。
--
-- ## なぜ migration が要るか
--
-- 新しく作る空間・プロセスの起動で呼び直す空間は `registerEmbeddingSpace` が同じことをする
-- （`ensureEmbeddingColumnsMainStorage`。列の一覧は `EMBEDDING_MAIN_STORAGE_COLUMNS`）。この migration は
-- 0022 と同じく、migration を当ててからプロセスを再起動するまでの窓を無くすため、当てた時点で在る
-- 埋め込みのテーブルすべてを、ここで MAIN にする。
--
-- ## 既存の行は書き直さない
--
-- `SET STORAGE` は列の定義（`pg_attribute.attstorage`）だけを書き換え、既に TOAST に置かれた値は
-- そのまま残る（これから書く行だけが行の中に入る）。既存の行を行の中へ移す手順は ADR 0713「本番の手順」:
-- `UPDATE ... SET embedding = embedding` では移らない（同じ TOAST のポインタが引き継がれる。手元で実測）。
-- `embedding::real[]::vector` のように値を作り直して書くか、`VACUUM FULL` で表を書き直す。
--
-- ## ロック
--
-- `ALTER TABLE ... SET STORAGE` は `AccessExclusiveLock` を取る（読みも止める。`pg_locks` で実測）。
-- 行は書き直さないのでロックの間はメタデータの更新だけだが、migrate.ts の1ファイル=1トランザクションの中で
-- 全対象テーブルのロックをコミットまで握る。その表を読み書きしている長いトランザクションがあれば、それが
-- 終わるまで待ち、その間は後ろに並んだ読みも止まる。
--
-- ## 対象範囲
--
-- 0022 と同じ: `current_schema()` の中（`--schema` のときは migrate.ts の `SET LOCAL search_path` が指す
-- スキーマ）の、`memory_embeddings_` で始まり `vector` 型の `embedding` 列を持つ実テーブルだけ。
-- 既に MAIN の列には何もしない（ロックも取らない）。

DO $$
DECLARE
  target_table text;
  clauses text;
BEGIN
  FOR target_table IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = current_schema()
      AND t.table_type = 'BASE TABLE'
      AND starts_with(c.table_name, 'memory_embeddings_')
      AND c.column_name = 'embedding'
      AND c.udt_name = 'vector'
  LOOP
    SELECT string_agg(format('ALTER COLUMN %I SET STORAGE MAIN', a.attname), ', ' ORDER BY a.attnum)
      INTO clauses
    FROM pg_attribute a
    WHERE a.attrelid = format('%I.%I', current_schema(), target_table)::regclass
      AND a.attname IN ('tenant_id', 'embedding', 'model')
      AND NOT a.attisdropped
      AND a.attstorage <> 'm';

    IF clauses IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I ', current_schema(), target_table) || clauses;
    END IF;
  END LOOP;
END $$;
