import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { spawnSyncWithDeadline } from "./spawn-with-deadline.mjs";
import { resolveRequiredContexts, verdict } from "../ci-green-check-lib.mjs";

// ADR 0711: 下限（required status checks）を、classic の branch protection に加えて ruleset からも引く。
// 引けなければ今までどおり pending（ADR 0215 の「引けなかったから従来どおりに倒さない」を緩めない）。

const ok = (name) => ({ name, status: "completed", conclusion: "success" });

describe("resolveRequiredContexts（純関数）", () => {
  it("classic が無く（404 Branch not protected）、ruleset が読めれば、ruleset の集合を下限にする", () => {
    expect(
      resolveRequiredContexts(
        { kind: "absent" },
        { kind: "readable", contexts: ["build", "test"] },
      ),
    ).toEqual({ contexts: ["build", "test"], from: ["ruleset"] });
  });

  it("両方読めれば和集合（厳しい側）", () => {
    expect(
      resolveRequiredContexts(
        { kind: "readable", contexts: ["build", "lint"] },
        { kind: "readable", contexts: ["build", "test"] },
      ),
    ).toEqual({ contexts: ["build", "lint", "test"], from: ["branch protection", "ruleset"] });
  });

  it("classic が読めて ruleset が読めなければ、classic だけ（変更前と同じ下限）", () => {
    expect(
      resolveRequiredContexts(
        { kind: "readable", contexts: ["build"] },
        { kind: "unreadable", warning: "x" },
      ),
    ).toEqual({ contexts: ["build"], from: ["branch protection"] });
  });

  it("🔴 classic が無く ruleset も読めなければ null（verdict は pending）", () => {
    const r = resolveRequiredContexts({ kind: "absent" }, { kind: "unreadable", warning: "x" });
    expect(r.contexts).toBeNull();
    expect(verdict([ok("build"), ok("test")], r.contexts).status).toBe("pending");
  });

  it("🔴 classic が（404 Branch not protected 以外の理由で）読めなければ、ruleset が読めても null——classic にしか無い required を取りこぼしうるので緩めない", () => {
    const r = resolveRequiredContexts(
      { kind: "unreadable", warning: "HTTP 403" },
      { kind: "readable", contexts: ["build", "test"] },
    );
    expect(r.contexts).toBeNull();
  });

  it("classic が無く、ruleset に required の規則も無ければ下限は空——verdict は pending（0件を緑にしない）", () => {
    const r = resolveRequiredContexts({ kind: "absent" }, { kind: "readable", contexts: [] });
    expect(r.contexts).toEqual([]);
    expect(verdict([ok("build")], r.contexts).status).toBe("pending");
  });
});

// --- CLI の配線（偽の gh）------------------------------------------------------------------

const script = fileURLToPath(new URL("../ci-green-check.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";
const tmpRoots = [];
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

/** `gh api repos/<o>/<r>/rules/branches/<b>` の1ページ（2026-12-11 に takecchi/mnemora の main で見た形を縮めたもの）。 */
const rulesPage = (contexts) => [
  { type: "deletion", ruleset_id: 1 },
  { type: "non_fast_forward", ruleset_id: 1 },
  {
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: false,
      required_status_checks: contexts.map((context) => ({ context, integration_id: 15368 })),
    },
    ruleset_id: 1,
  },
];

// classic は `protection`（"absent" なら 404 Branch not protected、"forbidden" なら 403）、
// ruleset は `rules`（null なら失敗）。ruleset は `--paginate --slurp` で引かれるので、ページの配列で返す。
const FAKE_GH = `#!${process.execPath}
const fs = require("node:fs");
const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_GH_CONFIG, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(cfg.log, JSON.stringify(args) + "\\n");
const fail = (m) => { process.stderr.write(m + "\\n"); process.exit(1); };
const j = args.join(" ");
// \`api\` の後の最初の「- で始まらない」引数が API の path（\`--paginate --slurp <path>\` も \`<path> --paginate -q ...\` もある）。
const path = args[0] === "api" ? args.slice(1).find((a) => !a.startsWith("-")) : "";
if (args[0] === "repo" && j.includes("nameWithOwner")) { console.log("o/r"); process.exit(0); }
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({ headRefOid: cfg.sha, isDraft: false, mergeStateStatus: "CLEAN", baseRefName: "main" }));
  process.exit(0);
}
if (args[0] === "api" && path.endsWith("/protection")) {
  if (cfg.protection === "absent") fail("gh: Branch not protected (HTTP 404)");
  if (cfg.protection === "forbidden") fail("gh: Resource not accessible by integration (HTTP 403)");
  console.log(JSON.stringify(cfg.protection)); process.exit(0);
}
if (args[0] === "api" && /\\/rules\\/branches\\/[^/]+$/.test(path)) {
  if (cfg.rules === null) fail("gh: Not Found (HTTP 404)");
  console.log(JSON.stringify(cfg.rules)); process.exit(0);
}
if (args[0] === "api" && path.includes("/check-runs")) {
  for (const r of cfg.checkRuns) console.log(JSON.stringify(r));
  process.exit(0);
}
if (args[0] === "api" && path.includes("/pulls/")) { console.log("clean"); process.exit(0); }
fail("unexpected gh call: " + j);
`;

function runCli(cfg, args = ["--pr", "5"]) {
  const dir = mkdtempSync(join(tmpdir(), "ci-green-ruleset-"));
  tmpRoots.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "cfg.json"), JSON.stringify({ log, sha: SHA, ...cfg }));
  const r = spawnSyncWithDeadline(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_GH_CONFIG: join(dir, "cfg.json"),
    },
  });
  const calls = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { ...r, calls };
}

const RULES = [rulesPage(["build", "test"])];

describe("ci-green-check.mjs は ruleset からも下限を引く（ADR 0711、偽の gh）", () => {
  it("classic が 404 Branch not protected でも、ruleset の必須の check が全部 success なら green（exit 0）", () => {
    const r = runCli({ protection: "absent", rules: RULES, checkRuns: [ok("build"), ok("test")] });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("main の ruleset）: 2件 — build, test");
    expect(r.stdout).toContain(`--match-head-commit ${SHA}`);
    const rulesCall = r.calls.find((c) => c.at(-1) === "repos/o/r/rules/branches/main");
    expect(rulesCall).toEqual(["api", "--paginate", "--slurp", "repos/o/r/rules/branches/main"]);
  });

  it("規則が2ページに分かれていても、全ページの必須の check を下限にする", () => {
    const r = runCli({
      protection: "absent",
      rules: [rulesPage(["build"]), rulesPage(["test"])],
      checkRuns: [ok("build")],
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("2件 — build, test");
  });

  it("🔴 陽性対照: ruleset の必須の1本（test）が登録されていなければ、ほかが全部 success でも green にしない", () => {
    const r = runCli({
      protection: "absent",
      rules: RULES,
      checkRuns: [ok("build"), ok("other")],
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("まだ登録されていない");
    expect(r.stdout).toContain("test");
    expect(r.stdout).not.toContain("gh pr merge");
  });

  it("🔴 陽性対照: ruleset の必須の1本が failure なら red（exit 1）", () => {
    const r = runCli({
      protection: "absent",
      rules: RULES,
      checkRuns: [ok("build"), { name: "test", status: "completed", conclusion: "failure" }],
    });
    expect(r.status).toBe(1);
  });

  it("🔴 classic が無く ruleset も引けなければ、check が全部 success でも pending（exit 2）", () => {
    const r = runCli({ protection: "absent", rules: null, checkRuns: [ok("build"), ok("test")] });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ruleset を取得できなかった");
    expect(r.stdout).toContain("下限が無いので判定は pending に落ちる");
    expect(r.stdout).not.toContain("gh pr merge");
  });

  it("🔴 classic が 403 で読めなければ、ruleset が読めても pending（classic にしか無い required を取りこぼさない）", () => {
    const r = runCli({
      protection: "forbidden",
      rules: RULES,
      checkRuns: [ok("build"), ok("test")],
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("branch protection を取得できなかった");
    expect(r.stdout).not.toContain("gh pr merge");
  });

  it("両方あれば和集合: classic にしか無い1本（lint）が欠けていたら green にしない", () => {
    const r = runCli({
      protection: { required_status_checks: { contexts: ["build", "lint"] } },
      rules: RULES,
      checkRuns: [ok("build"), ok("test")],
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toContain("branch protection + ruleset");
    expect(r.stdout).toContain("lint");
  });

  it("classic が読めて ruleset が引けなければ、classic だけを下限にする（変更前と同じ）", () => {
    const r = runCli({
      protection: { required_status_checks: { contexts: ["build", "test"] } },
      rules: null,
      checkRuns: [ok("build"), ok("test")],
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("main の branch protection）: 2件");
    expect(r.stderr).toContain("ruleset は読めなかった");
  });
});
