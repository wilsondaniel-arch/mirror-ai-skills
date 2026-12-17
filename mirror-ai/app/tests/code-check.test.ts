import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { codeCheck, pairDecisions, type AgentRequest } from "../src/code-check.ts";
import type { Finding, ModuleSummary, ReportSummary } from "../src/report-summary.ts";
import * as T from "../src/trajectory.ts";

const fns = { applyFixCheck: T.applyFixCheck, applyNewCheck: T.applyNewCheck, checkedHealth: T.checkedHealth, itemsOf: T.itemsOf };
const finding = (id: string, severity: Finding["severity"], files: string[], area: string): Finding => ({
  kind: "business-logic", id, area, severity, confidence: "Confirmed", weight: { High: 10, Medium: 4, Low: 1 }[severity], files, fingerprint: `fp-${id}-${area}`,
});
const module = (findings: Finding[]): ModuleSummary => ({
  key: "pay", label: "Pay", miscellaneous: false, findings,
  counts: { high: 0, highConfirmed: 0, medium: 0, low: 0, apiDrift: 0, uiDivergent: 0, hardcodedCopy: 0 },
  coverage: 1, incompleteSections: [], score: 100 - findings.reduce((s, f) => s + f.weight, 0), status: "green",
});
const md = (rows: [string, string][]) => `# Business logic audit — Pay\n\n| ID | Area | Android | iOS | Impact | Severity | Confidence |\n|---|---|---|---|---|---|---|\n${rows.map(([id, area]) => `| ${id} | ${area} | a | i | x | High | Confirmed |`).join("\n")}\n`;

test("code check: unchanged files settle without asking; Claude decides the rest; health moves only by confirmed changes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "code-check-test-"));
  try {
    const repo = path.join(dir, "android");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", repo]);
    git("config", "user.email", "t@t"); git("config", "user.name", "t");
    writeFileSync(path.join(repo, "a.kt"), "a1"); writeFileSync(path.join(repo, "b.kt"), "b1"); writeFileSync(path.join(repo, "c.kt"), "c1");
    git("add", "."); git("commit", "-qm", "one");
    const before = git("rev-parse", "HEAD");
    writeFileSync(path.join(repo, "a.kt"), "a2"); writeFileSync(path.join(repo, "c.kt"), "c2");
    git("commit", "-qam", "two");
    const after = git("rev-parse", "HEAD");

    const runOf = (folder: string, date: string, commit: string, findings: Finding[]): T.Run => ({
      folder, meta: { app: "caribbean", date, scope: "project", android: { commit } }, summary: { version: 1, modules: [module(findings)], totals: {} as ReportSummary["totals"], score: null, status: "green" },
    });
    // Old: A (a.kt, changed) and B (b.kt, unchanged) gone now. New: C (c.kt, changed) and D (b.kt, unchanged).
    const old = runOf("r1", "2026-11-01", before, [finding("BL-01", "High", ["a.kt"], "Timeout fallback"), finding("BL-02", "Medium", ["b.kt"], "Session expiry")]);
    const now = runOf("r2", "2026-11-02", after, [finding("BL-01", "Low", ["c.kt"], "Card brand mapping"), finding("BL-02", "Low", ["b.kt"], "Toast copy")]);
    const trajectory = T.computeTrajectory(now, [old], T.gitChangedFiles({ android: repo }));
    const asked: AgentRequest[] = [];
    const agent = async (request: AgentRequest) => {
      asked.push(request);
      const keys = [...request.user.matchAll(/^KEY: (.+)$/gm)].map((m) => m[1]);
      if (request.system.includes("are fixed in the NEW code")) return { results: keys.map((key) => ({ key, verdict: "fixed", reason: "gone", evidence: "a.kt:1" })) };
      return { results: keys.map((key) => ({ key, verdict: "introduced", reason: "added", evidence: "c.kt:1" })) };
    };
    const inputs = { current: now, currentMarkdown: md([["BL-01", "Card brand mapping"], ["BL-02", "Toast copy"]]), baselines: new Map([["r1", { run: old, markdown: md([["BL-01", "Timeout fallback"], ["BL-02", "Session expiry"]]) }]]) };
    await codeCheck(fns, trajectory, inputs, { android: repo }, T.gitChangedFiles({ android: repo }), { agent, log: () => {} });
    const m = trajectory.modules[0];
    // Only the rows whose files changed were asked about, each with a checkout of the right commit.
    assert.equal(asked.length, 2);
    assert.ok(asked.every((request) => request.codeDir && request.user.split("KEY:").length === 2));
    assert.deepEqual(m.problems.fixed.map((row) => row.id), ["BL-01"]);
    assert.deepEqual(m.problems.notFixed?.map((row) => [row.id, row.fixCheck?.verdict]), [["BL-02", "code_unchanged"]]);
    assert.deepEqual(m.problems.added.map((row) => row.id), ["BL-01"]);
    assert.deepEqual(m.problems.existedBefore?.map((row) => [row.id, row.newCheck?.verdict]), [["BL-02", "code_unchanged"]]);
    assert.equal(trajectory.trendScore, 5 - 1);
    // Health: earlier 86 less the missed Low (1) = 85; + fixed High (10) − new Low (1) = 94.
    assert.deepEqual([m.checkedScoreBefore, m.checkedScoreAfter], [85, 94]);
    // The checkouts are cleaned up.
    assert.equal(git("worktree", "list").split("\n").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pair check: a section is re-paired only when every row got an answer", async () => {
  const old: T.Run = { folder: "r1", meta: { date: "2026-11-01", scope: "project" }, summary: { version: 1, modules: [module([finding("BL-01", "High", ["a.kt"], "Enrollment selection"), finding("BL-02", "Medium", ["a.kt"], "Cancel account key")])], totals: {} as ReportSummary["totals"], score: null, status: "green" } };
  // The matcher pairs by shared file and wording; the new BL-01 is really the old BL-02.
  const now: T.Run = { folder: "r2", meta: { date: "2026-11-02", scope: "project" }, summary: { version: 1, modules: [module([finding("BL-01", "Medium", ["a.kt"], "Enrollment selection fallback")])], totals: {} as ReportSummary["totals"], score: null, status: "green" } };
  const trajectory = T.computeTrajectory(now, [old], () => null);
  const inputs = { current: now, currentMarkdown: md([["BL-01", "Cancel request account number"]]), baselines: new Map([["r1", { run: old, markdown: md([["BL-01", "Enrollment selection"], ["BL-02", "Cancel account key"]]) }]]) };
  const paired = trajectory.modules[0].problems.stillOpen.map((row) => row.earlier?.id);
  const agent = async () => ({ results: [{ section: "Pay", now_key: "[BL-01|Enrollment selection fallback]", old_key: "BL-02|Cancel account key", reason: "same" }] });
  const overrides = await pairDecisions(fns, trajectory, inputs, { agent, log: () => {} });
  assert.deepEqual(paired, ["BL-01"]); // the matcher pairs the wrong row
  const redone = T.computeTrajectory(now, [old], () => null, null, null, overrides);
  assert.deepEqual(redone.modules[0].problems.stillOpen.map((row) => row.earlier?.id), ["BL-02"]);
  assert.deepEqual(redone.modules[0].problems.fixed.map((row) => row.id), ["BL-01"]);
});
