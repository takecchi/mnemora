# ADR 0711: `ci-green-check.mjs` は、下限（required status checks）を ruleset からも引く

- **状態**: 採用 (2026-12)
- **日付**: 2026-12-11

出所の区別: 【現物】は読んだコード・文書・API の応答、【実測】は手元で走らせた結果、【判断】は担い手（Claude Code）の判断。ruleset も下限として読むこと・どちらも引けないときは pending を保つことは、依頼者（オーナー）の指示である。

**⚠ この ADR の番号は仮である。** マージの直前に `node scripts/adr-renumber.mjs` が確定する（[ADR 0179](./0179-adr-number-assigned-at-merge.md)）。

## 文脈

- 【現物】`ci-green-check.mjs` は、緑の判定の下限を classic の branch protection（`repos/<o>/<r>/branches/<base>/protection`）の `required_status_checks.contexts` からだけ引いていた。引けなければ pending（[ADR 0215](./0215-ci-green-check-lower-bound-from-required-status-checks.md)）。
- 【現物】main の required は 2026-10-07 から ruleset（id 24620137）にあり、classic の branch protection は `404 Branch not protected` を返す。`.github/required-status-checks.json` の `note` にも同じことが書かれ、`check-required-status-checks-lib.mjs` は classic と ruleset の両方を読んでいる（[ADR 0279](./0279-required-status-checks-declaration-and-check.md)）。
- 【実測】2026-12-11、PR #2129（head `2be65440`）で `node scripts/ci-green-check.mjs --pr 2129` が exit 2（pending）を返した。この sha の check-run は 20 本すべて completed かつ success で、ruleset の required 6 本も全部そろって success だった。⟹ **この道具は、required が ruleset に移ってからどの PR にも緑を出せない状態だった。**
- 担い手は ADR 0215 の「引けなかったから従来どおりに倒さない」に従ってマージせずに止まり、オーナー（依頼者経由）が道具を直すことを決めた。

## 何を決めたか【判断】

1. **下限を2か所から引く。**classic の branch protection と、ruleset（`repos/<o>/<r>/rules/branches/<base>`。`--paginate --slurp` で全ページ）。GitHub は両方を課すので、読めたものの**和集合**を下限にする（厳しい側）。
2. **ruleset の解釈と、classic の「無い」の見分けは、`check-required-status-checks-lib.mjs` の `contextsFromBranchRules` と `isClassicProtectionAbsent` をそのまま使う。**同じ応答を2通りに読まない。
3. **今より緩めない。**次のときは下限を `null` にし、判定は pending（ADR 0215 のまま）:
   - classic が `404 Branch not protected` **以外**の理由で読めない（403・ほかの 404・JSON でない・`contexts` が配列でない）。ruleset が読めても、classic にしか無い required を取りこぼしうる。この場合は変更前も pending だった。
   - classic が無く（`404 Branch not protected`）、ruleset も読めない。
4. classic が読めて ruleset が読めないときは、classic だけを下限にする。ruleset を見ていなかった変更前と同じ下限で、緩めてはいない。
5. classic が無く、ruleset に required の規則も無いときは、下限は空（`[]`）。`verdict()` はこれまでどおり「必須チェックが0件」で pending にする。

純関数は `ci-green-check-lib.mjs` の `resolveRequiredContexts(classic, ruleset)`。

## 歯

`scripts/__tests__/ci-green-check-ruleset.test.mjs`（新規、14 件）:

- classic が `404 Branch not protected` で、ruleset の required が全部 success なら green（exit 0）。ruleset は `--paginate --slurp` で引き、2ページに分かれた規則も全部下限に入る。
- 陽性対照: ruleset の required の1本が登録されていなければ、ほかが全部 success でも green にしない（exit 2）。1本が failure なら red（exit 1）。
- classic が無く ruleset も引けなければ pending（exit 2）。classic が 403 なら、ruleset が読めても pending。
- 両方読めれば和集合（classic にしか無い1本が欠けていれば green にしない）。classic だけ読めれば classic だけ。

既存の歯の書き換え:

- `ci-green-check-verdict-reasons-and-cli-paths.test.mjs` の C1・C2・C3・C3b: 偽の gh は classic に `HTTP 404: Branch not protected` を、ruleset に失敗を返す。期待する判定（exit 2・pending・緑にしない）は変えず、警告の文言だけを新しい形（「classic の branch protection は無い」「ruleset を取得できなかった」）にした。
- `ci-green-check-cli.test.mjs`: 作業木を写す試験の、写すファイルの一覧に `check-required-status-checks-lib.mjs` を足した（新しい import のため）。

## 確かめたこと

- 【実測】関係する試験 7 ファイル・158 件が通過（手元、Node 24.22.1）。
- 【実測】変異試験（cp で退避して戻した）:
  - classic が読めないときの止め（`classic.kind === "unreadable"` → null）を「両方読めないときだけ」に緩める → 2 件が赤（403 の場合が緑に倒れる）。
  - CLI が ruleset を読まない（常に unreadable）→ 7 件が赤。
  - 下限から required の1本を落とす → 8 件が赤。陽性対照の「1本欠け」が exit 0（green）になって捕まった。
- 【実測】直した道具を PR #2129 に流した（`--recheck-after 10`）: 下限は「main の ruleset」6 件、2回とも 20 件すべて completed かつ success、`stable=true`、**green（exit 0）**。

## 確かめていないこと

- classic と ruleset の両方に required がある repo での実物の挙動（試験は偽の gh だけ）。
- 組織の ruleset（`ruleset_source_type: "Organization"`）が掛かる場合。`rules/branches` はそれも返すはずだが、実物では見ていない。
