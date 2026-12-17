import assert from "node:assert/strict";
import test from "node:test";
import type { Finding, ModuleSummary, ReportSummary } from "../src/report-summary.ts";
import { reportRows, shortlist, type JudgeFn, type Judgement } from "../src/logic-judge.ts";
import { computeTrajectory, refineWithLogic, type Run } from "../src/trajectory.ts";

const finding = (id: string, severity: Finding["severity"], files: string[], area: string): Finding => ({
  kind: "business-logic",
  id,
  area,
  severity,
  confidence: "Confirmed",
  weight: { High: 10, Medium: 4, Low: 1 }[severity],
  files,
  fingerprint: `fp-${id}-${area}`,
});
const module = (key: string, label: string, findings: Finding[]): ModuleSummary => ({
  key,
  label,
  miscellaneous: false,
  findings,
  counts: { high: 0, highConfirmed: 0, medium: 0, low: 0, apiDrift: 0, uiDivergent: 0, hardcodedCopy: 0 },
  coverage: 1,
  incompleteSections: [],
  score: 100 - findings.reduce((sum, f) => sum + f.weight, 0),
  status: "green",
});
const run = (folder: string, date: string, modules: ModuleSummary[]): Run => ({
  folder,
  meta: { app: "caribbean", date, scope: "project", android: { commit: `a-${date}`, branch: "caribbean/release/x" }, ios: { commit: `i-${date}`, branch: "caribbean/release/x" } },
  summary: { version: 1, modules, totals: {} as ReportSummary["totals"], score: null, status: "green" },
});
const allChanged = () => new Set(["Pay.kt", "Pay.swift", "Wallet.kt", "Login.swift"]);

const PREV_MD = `# Business logic audit — Wallet
### 1. Business Logic Difference Matrix
| ID | Business Area | Android | iOS | Impact | Severity | Confidence |
|---|---|---|---|---|---|---|
| BL-12 | Payment account id fallback | — | \`paymentAccountId\` returns the literal "1234567890" (\`Pay.swift:40\`) | Placeholder account | Medium | Confirmed |
# Business logic audit — Pay
### 1. Business Logic Difference Matrix
| ID | Business Area | Android | iOS | Impact | Severity | Confidence |
|---|---|---|---|---|---|---|
| BL-02 | Due date source | Uses dueDate (\`Pay.kt:10\`) | Uses nextPayment (\`Pay.swift:20\`) | Different dates | High | Confirmed |`;

const NOW_MD = `# Business logic audit — Pay
### 1. Business Logic Difference Matrix
| ID | Business Area | Android | iOS | Impact | Severity | Confidence |
|---|---|---|---|---|---|---|
| BL-01 | Next payment date | Overwrites with dueDate (\`Pay.kt:10\`) | Prefers nextPaymentDisplay (\`Pay.swift:20\`) | Different dates | High | Confirmed |
| BL-03 | Placeholder account id | — | Returns "1234567890" as \`paymentAccountId\` (\`Pay.swift:41\`) | Payment to a fake account | High | Confirmed |
| BL-04 | Login banner | Shows banner (\`Login.swift:5\`) | — | Copy differs | Low | Confirmed |`;

test("reportRows reads every finding row with its section", () => {
  const rows = reportRows(PREV_MD);
  assert.deepEqual(rows.map((row) => `${row.section} ${row.id}`), ["Wallet BL-12", "Pay BL-02"]);
});

test("the shortlist finds earlier findings by shared files and code names, in any section", () => {
  const now = reportRows(NOW_MD).find((row) => row.id === "BL-03")!;
  const earlier = reportRows(PREV_MD).map((row) => ({ ...row, report: "prev" }));
  const picks = shortlist(now, earlier);
  assert.equal(picks[0].ref, "prev · Wallet BL-12"); // other section, same literal and code name
  assert.equal(shortlist(reportRows(NOW_MD).find((row) => row.id === "BL-04")!, earlier).length, 0); // nothing touches Login.swift
});

test("the logic check moves 'existed' (older report only) to old (came back, not scored), lists 'changed' as new, and keeps unanswered ones new", async () => {
  const before = run("prev", "2026-11-18T00:00:00Z", [module("pay", "Pay", [finding("BL-02", "High", ["Pay.kt", "Pay.swift"], "Due date source")])]);
  const now = run("now", "2026-12-07T00:00:00Z", [
    module("pay", "Pay", [
      finding("BL-01", "High", ["Pay.kt", "Pay.swift"], "Next payment date"),
      finding("BL-03", "High", ["Pay.swift"], "Placeholder account id"),
      finding("BL-04", "Low", ["Login.swift"], "Login banner"),
    ]),
  ]);
  const trajectory = computeTrajectory(now, [before], allChanged);
  const newBefore = trajectory.newProblems;
  const scoreBefore = trajectory.trendScore!;
  assert.ok(newBefore >= 2);
  const asked: string[] = [];
  const judge: JudgeFn = async (items) => {
    asked.push(...items.map((item) => item.key));
    const out = new Map<string, Judgement>();
    for (const item of items) {
      if (item.key === "Pay BL-03") out.set(item.key, { key: item.key, verdict: "existed", previous: "prev · Wallet BL-12", logicNow: "iOS uses a literal account id.", reason: "Same literal fallback." });
      if (item.key === "Pay BL-01") out.set(item.key, { key: item.key, verdict: "changed", previous: "prev · Pay BL-02", logicNow: "Android overwrites the API date.", reason: "Same area, now Android overwrites." });
    }
    return out;
  };
  await refineWithLogic(trajectory, NOW_MD, [{ report: "prev", markdown: PREV_MD }], judge);
  assert.ok(!asked.includes("Pay BL-04")); // no earlier finding touches it: new without asking
  const pay = trajectory.modules.find((m) => m.key === "pay")!;
  // BL-03 matched a Wallet row that is not in the baseline's fixed list: it came back (still new impact).
  assert.deepEqual(pay.problems.seenBefore.map((row) => row.id), []);
  assert.deepEqual(pay.problems.cameBack.map((row) => row.id), ["BL-03"]);
  assert.deepEqual(pay.problems.changed.map((row) => row.id), ["BL-01"]);
  assert.ok(!pay.problems.added.some((row) => row.id === "BL-03" || row.id === "BL-01"));
  assert.equal(trajectory.changedProblems, 1);
  assert.equal(trajectory.cameBack, 1);
  assert.equal(trajectory.newProblems, newBefore - 1); // new = added + changed
  assert.equal(trajectory.trendScore, scoreBefore + 5); // BL-03 (High) is old now: no longer scored; 'changed' BL-01 stays new
  assert.equal(trajectory.logicCheck?.status, "done");
});

test("the logic check pairs 'existed' with the baseline row it replaces: one problem, not fixed + new", async () => {
  const before = run("prev", "2026-11-18T00:00:00Z", [module("pay", "Pay", [finding("BL-02", "High", ["Pay.kt", "Pay.swift"], "Due date source")])]);
  const now = run("now", "2026-12-07T00:00:00Z", [module("pay", "Pay", [finding("BL-01", "Medium", ["Pay.kt", "Pay.swift"], "Next payment date")])]);
  const trajectory = computeTrajectory(now, [before], allChanged);
  assert.equal(trajectory.trendScore, 2); // +5 fixed - 3 new, before the logic check
  const judge: JudgeFn = async (items) =>
    new Map(items.map((item) => [item.key, { key: item.key, verdict: "existed" as const, previous: "prev · Pay BL-02", logicNow: "Same due date source.", reason: "Same problem, reworded." }]));
  await refineWithLogic(trajectory, NOW_MD, [{ report: "prev", markdown: PREV_MD }], judge);
  const pay = trajectory.modules[0];
  assert.equal(pay.fixed, 0);
  assert.equal(pay.problems.added.length, 0);
  assert.deepEqual(pay.problems.severityChanged.map((row) => [row.severityBefore, row.severity, row.impact]), [["High", "Medium", 2]]);
  assert.equal(trajectory.trendScore, 0); // one problem still open: neither fixed nor new
});

test("a failing judge leaves the trend as it was", async () => {
  const before = run("prev", "2026-11-18T00:00:00Z", [module("pay", "Pay", [finding("BL-02", "High", ["Pay.kt"], "Due date source")])]);
  const now = run("now", "2026-12-07T00:00:00Z", [module("pay", "Pay", [finding("BL-01", "High", ["Pay.kt", "Pay.swift"], "Next payment date")])]);
  const trajectory = computeTrajectory(now, [before], allChanged);
  const snapshot = { newProblems: trajectory.newProblems, trendScore: trajectory.trendScore };
  await refineWithLogic(trajectory, NOW_MD, [{ report: "prev", markdown: PREV_MD }], async () => {
    throw new Error("claude unavailable");
  });
  assert.equal(trajectory.newProblems, snapshot.newProblems);
  assert.equal(trajectory.trendScore, snapshot.trendScore);
  assert.equal(trajectory.logicCheck?.status, "failed");
});
