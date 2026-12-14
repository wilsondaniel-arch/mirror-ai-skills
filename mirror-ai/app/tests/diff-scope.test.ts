import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { branchLabel, newCodeLabel } from "../src/branch-label.ts";
import { newCodeSides } from "../src/budget-audit.ts";
import {
  baseBranchFor,
  citesChange,
  clearDiffScope,
  diffIdentity,
  diffScope,
  dropUnchangedRows,
  focusOnChanges,
  markChanged,
  parseUnifiedDiff,
  repoDiff,
  type DiffScope,
} from "../src/diff-scope.ts";
import { reportFolderName } from "../src/reports-home.ts";
import { isNewCodeRun } from "../src/trajectory.ts";
import type { ModuleDef } from "../src/types.ts";

test("parseUnifiedDiff keeps added and changed line ranges and ignores pure deletions", () => {
  const diff = [
    "diff --git a/app/Pay.kt b/app/Pay.kt",
    "--- a/app/Pay.kt",
    "+++ b/app/Pay.kt",
    "@@ -10,2 +10,3 @@ fun pay()",
    "@@ -40,3 +41,0 @@",
    "@@ -60 +61 @@",
    "diff --git a/Old.swift b/Old.swift",
    "--- a/Old.swift",
    "+++ /dev/null",
    "@@ -1,5 +0,0 @@",
  ].join("\n");
  const files = parseUnifiedDiff(diff);
  assert.deepEqual([...files.keys()], ["app/Pay.kt"]);
  assert.deepEqual(files.get("app/Pay.kt"), [[10, 12], [61, 61]]);
});

test("markChanged marks only new lines; focusOnChanges keeps them with context", () => {
  const body = Array.from({ length: 200 }, (_, i) => `${i + 1}|line ${i + 1}`).join("\n");
  const marked = markChanged(body, [[100, 101]]);
  assert.match(marked, /^>100\|line 100$/m);
  assert.match(marked, /^99\|line 99$/m);
  const focused = focusOnChanges(marked, [[100, 101]], 5);
  assert.match(focused, /^>101\|line 101$/m);
  assert.match(focused, /^95\|line 95$/m);
  assert.doesNotMatch(focused, /^50\|/m);
  assert.match(focused, /not shown \(unchanged\)/);
});

const scope: DiffScope = {
  android: { base: "release/sprint-23", mergeBase: "aaa", head: "bbb", files: new Map([["app/src/Pay.kt", [[10, 20]]]]), addedLines: 11 },
  ios: { base: "release/sprint-23", mergeBase: "ccc", head: "ddd", files: new Map(), addedLines: 0 },
};

test("citesChange: a citation counts only when it overlaps a changed range", () => {
  assert.equal(citesChange("app/src/Pay.kt:15", scope.android.files), true);
  assert.equal(citesChange("`app/src/Pay.kt:18-30`", scope.android.files), true);
  assert.equal(citesChange("app/src/Pay.kt:25", scope.android.files), false);
  assert.equal(citesChange("src/Pay.kt:12", scope.android.files), true); // relative to a sub-folder
  assert.equal(citesChange("Pay.swift:12", scope.android.files), false);
});

test("dropUnchangedRows removes rows on existing code only and renumbers the rest", () => {
  const section = [
    "| ID | Business Area | Android Behavior | iOS Behavior | Business Impact | Severity | Confidence |",
    "|---|---|---|---|---|---|---|",
    "| BL-01 | Old rule | Uses x (`app/src/Pay.kt:40`) | Uses y (`Pay.swift:3`) | Differs. | High | Confirmed |",
    "| BL-02 | New rule | New check (`app/src/Pay.kt:12`) | Missing (`Pay.swift:9`) | Differs. | Medium | Confirmed |",
    "| BL-03 | No citation | Something | Something else | Differs. | Low | Potential |",
  ].join("\n");
  const { text, dropped } = dropUnchangedRows(section, scope);
  assert.equal(dropped, 1);
  assert.doesNotMatch(text, /Old rule/);
  assert.match(text, /\| BL-01 \| New rule/);
  assert.match(text, /\| BL-02 \| No citation/);
});

const source = (relativePath: string, lines = 30) => {
  const text = Array.from({ length: lines }, (_, i) => `val line${i + 1} = ${i + 1}`).join("\n");
  return { relativePath, text, lower: text.toLowerCase() };
};
const ranked = (relativePath: string) => ({ source: source(relativePath), body: "1|x", lines: 30 });

test("Android changed, iOS not: only the changed Android files, with iOS module code as reference", () => {
  const def = { id: "pay", label: "Pay", keywords: ["pay"] } as ModuleDef;
  const android = { platform: "Android" as const, root: "/a", matched: 2, files: [ranked("app/src/Pay.kt"), ranked("app/src/PayOld.kt")] };
  const ios = { platform: "iOS" as const, root: "/i", matched: 2, files: [ranked("Pay.swift"), ranked("PayView.swift")] };
  const sides = newCodeSides(def, android, ios, scope);
  assert.deepEqual(sides.android.files.map((f) => [f.source.relativePath, !!f.changed, !!f.reference]), [["app/src/Pay.kt", true, false], ["app/src/PayOld.kt", false, true]]);
  assert.match(sides.android.files[0].body, /^>10\|/m);
  assert.deepEqual(sides.ios.files.map((f) => [f.source.relativePath, !!f.reference]), [["Pay.swift", true], ["PayView.swift", true]]);
});

test("a module with no changed file gets nothing to scan; Miscellaneous gets no reference files", () => {
  const def = { id: "topup", label: "Topup", keywords: ["topup"] } as ModuleDef;
  const side = (platform: "Android" | "iOS", files: string[]) => ({ platform, root: "/", matched: files.length, files: files.map(ranked) });
  const none = newCodeSides(def, side("Android", ["app/Topup.kt"]), side("iOS", ["Topup.swift"]), scope);
  assert.equal(none.android.files.length + none.ios.files.length, 0);
  const misc = { id: "miscellaneous", label: "Miscellaneous", keywords: [], files: { android: [], ios: [] } } as unknown as ModuleDef;
  const sides = newCodeSides(misc, side("Android", ["app/src/Pay.kt", "app/Other.kt"]), side("iOS", ["Other.swift"]), scope);
  assert.deepEqual(sides.android.files.map((f) => f.source.relativePath), ["app/src/Pay.kt"]);
  assert.equal(sides.ios.files.length, 0);
});

test("folder, labels and trend: a new-code run is DIFF, says its base and is never a trend baseline", () => {
  const diff = { android: { base: "caribbean/release/sprint-23" }, ios: { base: "caribbean/release/sprint-23" } };
  assert.equal(reportFolderName("caribbean", { scope: "project", security: true, date: "2026-12-14T06:00:00Z", diff }), "Caribbean-DIFF-SEC-2026-12-14");
  assert.equal(reportFolderName("caribbean", { scope: "project", security: true, date: "2026-12-14T06:00:00Z" }), "Caribbean-ALL-SEC-2026-12-14");
  assert.equal(newCodeLabel({ diff }, { short: true }), "new code since sprint-23");
  assert.equal(branchLabel({ branch: "caribbean/release/sprint-24", diff }), "caribbean/release/sprint-24 (new code since caribbean/release/sprint-23)");
  assert.equal(branchLabel({ branch: "caribbean/release/sprint-24" }), "caribbean/release/sprint-24");
  assert.equal(isNewCodeRun({ diff }), true);
  assert.equal(isNewCodeRun({}), false);
});

test("base branch: per-platform overrides the shared one", () => {
  assert.equal(baseBranchFor("android", { MIRROR_AI_BASE_BRANCH: "s23" }), "s23");
  assert.equal(baseBranchFor("ios", { MIRROR_AI_BASE_BRANCH: "s23", MIRROR_AI_IOS_BASE_BRANCH: "s22" }), "s22");
  assert.equal(baseBranchFor("ios", {}), "");
});

test("repoDiff on a real repository: only what the sprint branch adds since it left the base", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mirror-diff-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "sprint-23");
    mkdirSync(path.join(dir, "app"));
    writeFileSync(path.join(dir, "app/Pay.kt"), "a\nb\nc\n");
    writeFileSync(path.join(dir, "app/Gone.kt"), "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "sprint-24");
    writeFileSync(path.join(dir, "app/Pay.kt"), "a\nB\nc\nd\n");
    writeFileSync(path.join(dir, "app/New.kt"), "n1\nn2\n");
    rmSync(path.join(dir, "app/Gone.kt"));
    git("add", "-A");
    git("commit", "-q", "-m", "sprint 24");
    // The base moves on after the cut: its later commits are not this branch's new code.
    git("checkout", "-q", "sprint-23");
    writeFileSync(path.join(dir, "app/Hotfix.kt"), "h\n");
    git("add", "-A");
    git("commit", "-q", "-m", "hotfix on base");
    git("checkout", "-q", "sprint-24");
    const result = repoDiff(dir, "sprint-23");
    assert.deepEqual(Object.fromEntries(result.files), { "app/New.kt": [[1, 2]], "app/Pay.kt": [[2, 2], [4, 4]] });
    assert.equal(result.addedLines, 4);
    clearDiffScope();
    const found = diffScope(dir, dir, { MIRROR_AI_BASE_BRANCH: "sprint-23" });
    assert.equal(found?.android.files.size, 2);
    assert.match(diffIdentity(dir, dir, { MIRROR_AI_BASE_BRANCH: "sprint-23" }), /new-code:sprint-23@/);
    assert.throws(() => repoDiff(dir, "no-such-branch"), /no common commit/);
  } finally {
    clearDiffScope();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changeIsAbout: named files and changed lines count, neighbours in a shared list do not", async () => {
  const { changeIsAbout } = await import("../src/diff-scope.ts");
  const constants = ["object ApiConstant {", '  const val TOPUP = "topup"', '  const val BANNER_AUDIT = "banner/audit"', '  const val VOUCHER = "voucher"', "}"].join("\n");
  assert.equal(changeIsAbout("core/ApiConstant.kt", constants, [[3, 3]], ["TOPUP"]), false); // neighbour only
  assert.equal(changeIsAbout("core/ApiConstant.kt", constants, [[2, 2]], ["TOPUP"]), true); // the changed line
  const viewModel = ["class HomeViewModel {", "  fun refreshAutoPay() {", "    val a = 1", "    val b = 2", "  }", "}"].join("\n");
  assert.equal(changeIsAbout("feature/HomeViewModel.kt", viewModel, [[4, 4]], ["AutoPay"]), true); // inside fun refreshAutoPay
  assert.equal(changeIsAbout("feature/topup/TopupScreen.kt", "x", [[1, 1]], ["topup"]), true); // named for the module
});
