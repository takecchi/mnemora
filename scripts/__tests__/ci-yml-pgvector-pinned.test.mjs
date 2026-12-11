import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// ADR 0710: CI(と手元の docker-compose)の pgvector イメージは、版を固定したタグで引く。
// `pgvector/pgvector:pg17` のような版の無いタグは、上流が新しい版を出した日に黙って中身が変わる
// (2026-12-08 に pgvector 1.0.0 が出て、HNSW の iterative scan が既定で有効になり、
// 変更の無い既存の歯が赤くなった)。版を上げるのは、この定数を書き換える別の PR で行う。
const PINNED_TAG = "0.8.7-pg17";

const CI_YML_PATH = fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url));
const COMPOSE_PATH = fileURLToPath(new URL("../../docker-compose.yml", import.meta.url));

/**
 * `image: pgvector/pgvector:<tag>` の行を、インデントを問わず全部拾う。
 *
 * @param {string} text
 * @returns {{ line: number, tag: string }[]}
 */
function pgvectorImageTags(text) {
  return text.split("\n").flatMap((line, index) => {
    const matched = /^\s*image: pgvector\/pgvector:(\S+)\s*$/.exec(line);
    return matched ? [{ line: index + 1, tag: matched[1] }] : [];
  });
}

/**
 * 版(x.y.z)を含まないタグを返す。
 *
 * @param {{ line: number, tag: string }[]} images
 */
function unpinned(images) {
  return images.filter((image) => !/^\d+\.\d+\.\d+-pg\d+$/.test(image.tag));
}

describe("pgvector のイメージは版を固定したタグで引く(ADR 0710)", () => {
  const ciImages = pgvectorImageTags(readFileSync(CI_YML_PATH, "utf8"));
  const composeImages = pgvectorImageTags(readFileSync(COMPOSE_PATH, "utf8"));

  it("ci.yml に pgvector のイメージが1本以上あり、docker-compose.yml に1本ある(抽出が空回りしない)", () => {
    expect(ciImages.length).toBeGreaterThan(0);
    expect(composeImages.length).toBe(1);
  });

  it("どれも版の無いタグ(pg17 など)ではない", () => {
    expect(unpinned(ciImages)).toEqual([]);
    expect(unpinned(composeImages)).toEqual([]);
  });

  it(`どれも同じ固定した版(${PINNED_TAG})を指す`, () => {
    for (const image of [...ciImages, ...composeImages]) {
      expect(image.tag, `行 ${image.line}`).toBe(PINNED_TAG);
    }
  });

  it("陽性対照: 1か所でも版の無いタグに戻すと、上の検査が拾う", () => {
    const text = [
      "        image: pgvector/pgvector:0.8.7-pg17",
      "        image: pgvector/pgvector:pg17",
      "    image: pgvector/pgvector:pg17-trixie",
    ].join("\n");
    expect(unpinned(pgvectorImageTags(text))).toEqual([
      { line: 2, tag: "pg17" },
      { line: 3, tag: "pg17-trixie" },
    ]);
  });
});
