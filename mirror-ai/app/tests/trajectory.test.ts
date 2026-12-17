import assert from "node:assert/strict";
import test from "node:test";
import type { Finding, ModuleSummary, ReportSummary } from "../src/report-summary.ts";
import { buildMessage } from "../src/send-mail.ts";
import { renderEmail, subjectOf } from "../src/trajectory-email.ts";
import { applyFixCheck, applyNewCheck, checkedHealth, computeTrajectory, matchItems, sameFinding, type ChangedFiles, type Run } from "../src/trajectory.ts";

const finding = (id: string, severity: Finding["severity"], files: string[], area = id): Finding => ({
  kind: "business-logic",
  id,
  area,
  severity,
  confidence: "Confirmed",
  weight: { High: 10, Medium: 4, Low: 1 }[severity],
  files,
  fingerprint: `fp-${files.join(",")}-${area}`,
});

const module = (key: string, findings: Finding[], score = 100 - findings.reduce((s, f) => s + f.weight, 0)): ModuleSummary => ({
  key,
  label: key.charAt(0).toUpperCase() + key.slice(1),
  miscellaneous: false,
  findings,
  counts: { high: 0, highConfirmed: 0, medium: 0, low: 0, apiDrift: 0, uiDivergent: 0, hardcodedCopy: 0 },
  coverage: 1,
  incompleteSections: [],
  score,
  status: "green",
});

const run = (folder: string, date: string, modules: ModuleSummary[], scope: "project" | "modules" = "project", commit = date): Run => ({
  folder,
  meta: { app: "caribbean", date, scope, android: { commit: `a-${commit}` }, ios: { commit: `i-${commit}` }, reportUrl: "https://example/report.html", jiraKey: "TER-1" },
  summary: { version: 1, modules, totals: {} as ReportSummary["totals"], score: null, status: "green" },
});

const allChanged: ChangedFiles = () => new Set(["a.kt", "b.kt", "c.kt", "d.kt"]);
const noneChanged: ChangedFiles = () => new Set();

test("a fix in a changed file is better; a new High in a changed file is worse", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"]), finding("BL-02", "Medium", ["b.kt"])])]);
  const fixed = run("r2", "2026-11-02", [module("pay", [finding("BL-02", "Medium", ["b.kt"])])]);
  const better = computeTrajectory(fixed, [before], allChanged);
  assert.equal(better.direction, "better");
  assert.equal(better.fixed, 1);
  assert.equal(better.newProblems, 0);
  assert.equal(better.result, "GAIN");
  assert.equal(better.trendScore, 5); // High fixed: +5

  const broke = run("r3", "2026-11-02", [module("pay", [finding("BL-01", "High", ["a.kt"]), finding("BL-02", "Medium", ["b.kt"]), finding("BL-03", "High", ["c.kt"])])]);
  const worse = computeTrajectory(broke, [before], allChanged);
  assert.equal(worse.direction, "worse");
  assert.equal(worse.newProblems, 1);
  assert.equal(worse.bigOpen - worse.bigOpenBefore, 1);
  assert.equal(worse.trendScore, -5); // High new: -5
});

test("trend score = fixed - new; a severity change of an open problem does not count", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"], "Timeout fallback"), finding("BL-02", "High", ["b.kt"], "Session expiry"), finding("BL-03", "Low", ["c.kt"], "Copy text")])]);
  // BL-01 fixed (+5), BL-02 High -> Low (listed, not scored), BL-03 unchanged, BL-04 new Medium (-3).
  const after = run("r2", "2026-11-02", [module("pay", [finding("BL-02", "Low", ["b.kt"], "Session expiry"), finding("BL-03", "Low", ["c.kt"], "Copy text"), finding("BL-04", "Medium", ["d.kt"], "Retry button")])]);
  const trajectory = computeTrajectory(after, [before], allChanged);
  const pay = trajectory.modules[0];
  assert.equal(pay.resolvedImpact, 5);
  assert.equal(pay.newImpact, 3);
  assert.equal(pay.severityChangeImpact, 4);
  assert.equal(pay.trendScore, 2);
  assert.equal(pay.result, "GAIN");
  assert.equal(pay.unchanged, 1);
  assert.deepEqual(pay.problems.severityChanged.map((row) => [row.severityBefore, row.severity, row.impact]), [["High", "Low", 4]]);
  // Equal new and fixed impact is stable.
  const swap = run("r3", "2026-11-02", [module("pay", [finding("BL-02", "High", ["b.kt"], "Session expiry"), finding("BL-03", "Low", ["c.kt"], "Copy text"), finding("BL-05", "High", ["d.kt"], "Retry button")])]);
  assert.equal(computeTrajectory(swap, [before], allChanged).result, "STABLE");
});

test("a section with nothing to compare is not assessed", () => {
  const only = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])]);
  const first = computeTrajectory(only, [], allChanged);
  assert.equal(first.modules[0].result, "NOT_ASSESSED");
  assert.equal(first.modules[0].trendScore, null);
  assert.equal(first.result, "NOT_ASSESSED");
});

test("changes count the same whether or not their files changed", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])]);
  const after = run("r2", "2026-11-02", [module("pay", [finding("BL-09", "Medium", ["d.kt"], "something else")])]);
  const touched = computeTrajectory(after, [before], allChanged);
  const untouched = computeTrajectory(after, [before], noneChanged);
  for (const trajectory of [touched, untouched]) {
    assert.equal(trajectory.newProblems, 1);
    assert.equal(trajectory.fixed, 1);
    assert.equal(trajectory.trendScore, 2); // +5 fixed - 3 new
  }
});

test("same commits on both platforms: no code change", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])], "project", "same");
  const after = run("r2", "2026-11-02", [module("pay", [])], "project", "same");
  const trajectory = computeTrajectory(after, [before], allChanged);
  assert.equal(trajectory.noCodeChange, true);
  assert.match(subjectOf(trajectory), /No code change/);
});

test("a finding fixed earlier and back again counts as came back", () => {
  const first = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"], "Idle timeout fallback")])]);
  const second = run("r2", "2026-11-02", [module("pay", [])]);
  const third = run("r3", "2026-11-03", [module("pay", [finding("BL-04", "High", ["a.kt"], "Idle timeout fallback value")])]);
  const trajectory = computeTrajectory(third, [first, second], allChanged);
  assert.equal(trajectory.cameBack, 1);
  assert.equal(trajectory.newProblems, 0);
});

test("matching survives a renumbered row with the same files and wording", () => {
  const a = finding("BL-01", "Medium", ["a.kt", "b.kt"], "Timeout unit parsing");
  const b = { ...finding("BL-07", "Medium", ["a.kt", "b.kt", "c.kt"], "Timeout unit parsing differs"), fingerprint: "other" };
  const items = (f: Finding) => [{ module: "m", id: f.id, severity: f.severity, kind: f.kind, area: f.area, files: f.files, fingerprint: f.fingerprint, weight: f.weight, big: false, serious: false }];
  const { pairs } = matchItems(items(a), items(b));
  assert.equal(pairs.length, 1);
});

test("first check, module runs and the email", () => {
  const only = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])]);
  const first = computeTrajectory(only, [], allChanged);
  assert.equal(first.firstCheck, true);
  assert.match(renderEmail(first).text, /First check, nothing to compare yet/);

  const full = run("f", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])]), module("wallet", [finding("BL-01", "Medium", ["b.kt"])])]);
  const partial = run("p", "2026-11-05", [module("pay", [])], "modules");
  const trajectory = computeTrajectory(partial, [full], allChanged, 2);
  assert.equal(trajectory.scope, "modules");
  assert.ok(trajectory.wholeApp);
  assert.equal(trajectory.wholeApp!.notRechecked, 1);
  const email = renderEmail(trajectory);
  assert.match(email.subject, /^▲ \+\d+ points? better · Caribbean app · 1 section checked · 0 new problems$/);
  assert.match(email.text, /\nPay\n/);
  assert.doesNotMatch(email.text, /Sections checked|not the whole app/);
  assert.match(renderEmail(computeTrajectory(full, [], allChanged)).text, /\nWhole Project\n/);
  assert.match(email.text, /Whole app right now/);
  assert.match(email.html, /See full report/);
});

test("the MIME message encodes a UTF-8 subject and both parts", () => {
  const message = buildMessage({ to: ["x@example.com"], subject: "▼ 16.7% worse", html: "<b>hi</b>", text: "hi" }, "bot@example.com");
  assert.match(message, /Subject: =\?UTF-8\?B\?/);
  assert.match(message, /text\/plain; charset=UTF-8/);
  assert.match(message, /text\/html; charset=UTF-8/);
});

test("the email names the sprint and branch that were audited", async () => {
  const { branchLine, sprintOf } = await import("../src/trajectory-email.ts");
  assert.equal(sprintOf("caribbean/release/sprint-21"), "Sprint 21");
  assert.equal(sprintOf("feature/v2.28/sprint_2.28"), "Sprint 2.28");
  assert.equal(sprintOf("feature/Sprint-22"), "Sprint 22");
  assert.equal(sprintOf("caribbean/feature/dev"), null);
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])]);
  const now = run("r2", "2026-11-02", [module("pay", [])]);
  now.meta.android = { ...now.meta.android, branch: "caribbean/release/sprint-21" };
  now.meta.ios = { ...now.meta.ios, branch: "caribbean/release/sprint-21" };
  const trajectory = computeTrajectory(now, [before], allChanged);
  assert.equal(branchLine(trajectory), "Sprint 21 (caribbean/release/sprint-21)");
  const email = renderEmail(trajectory);
  assert.match(email.subject, /· Sprint 21 ·/);
  assert.match(email.text, /Sprint 21 \(caribbean\/release\/sprint-21\)/);
  now.meta.ios = { ...now.meta.ios, branch: "release/netpulse-parity" };
  assert.equal(branchLine(computeTrajectory(now, [before], allChanged)), "Android: caribbean/release/sprint-21 · iPhone: release/netpulse-parity");
});

test("the email names the workspace when known", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"])])]);
  const now = run("r2", "2026-11-02", [module("pay", [])]);
  const named = renderEmail(computeTrajectory(now, [before], allChanged, null, "telco-mobile-apps-mirror-ai-superapp-caribbean-budget"));
  assert.match(named.text, /Workspace: telco-mobile-apps-mirror-ai-superapp-caribbean-budget/);
  assert.doesNotMatch(renderEmail(computeTrajectory(now, [before], allChanged)).text, /Workspace:/);
});

test("a report of another product (Curaçao) is never the baseline for a Caribbean run", async () => {
  const { productOf } = await import("../src/trajectory.ts");
  const branchRun = (folder: string, date: string, branch: string, modules: ModuleSummary[]) => {
    const r = run(folder, date, modules);
    r.meta.android = { ...r.meta.android, branch };
    r.meta.ios = { ...r.meta.ios, branch };
    return r;
  };
  assert.equal(productOf({ date: "", scope: "project", android: { branch: "caribbean/release/sprint-23" } }), "caribbean");
  assert.equal(productOf({ date: "", scope: "project", android: { branch: "curacao/releases/curacao-main" } }), "curacao");
  assert.equal(productOf({ date: "", scope: "project", android: { branch: "feature/Sprint-22" } }), "");
  const caribbean = branchRun("carib-21", "2026-11-18T07:00:00Z", "caribbean/release/sprint-21", [module("pay", [finding("BL-01", "High", ["a.kt"], "Due date source")])]);
  const curacao = branchRun("curacao", "2026-11-18T11:00:00Z", "curacao/releases/curacao-main", [module("pay", [finding("BL-05", "High", ["b.kt"], "Curaçao only")])]);
  const now = branchRun("carib-23", "2026-12-07T09:00:00Z", "caribbean/release/sprint-23", [module("pay", [finding("BL-03", "High", ["a.kt"], "Due date source")])]);
  const trajectory = computeTrajectory(now, [caribbean, curacao], allChanged);
  assert.equal(trajectory.modules[0].baselineFolder, "carib-21");
  assert.equal(trajectory.fixed, 0); // the Curaçao-only BL-05 is not a Caribbean fix
  assert.equal(trajectory.newProblems, 0); // BL-03 is the old BL-01, renumbered
});

test("reworded rows are the same problem; different endpoints and different security findings are not", () => {
  const item = (kind: string, area: string, files: string[], extra: Record<string, string> = {}) =>
    ({ module: "m", id: "X", severity: "Medium", kind, area, files, fingerprint: `${kind}${area}${files}`, weight: 4, big: false, serious: false, ...extra }) as never;
  // Business logic, reworded and renumbered, same file.
  assert.equal(sameFinding(item("business-logic", "Voucher failure feedback", ["V.kt"]), item("business-logic", "Voucher redemption failure feedback", ["V.kt"])), true);
  assert.equal(sameFinding(item("business-logic", "Hosted top-up currency selection", ["T.kt"]), item("business-logic", "Top-up currency selection", ["T.kt"])), true);
  // API rows: the endpoint decides.
  assert.equal(sameFinding(item("api-high-risk", "`initiateBillPayment` `HDR`, `BODY`", []), item("api-high-risk", "`initiateBillPayment` `BODY`", [])), true);
  assert.equal(sameFinding(item("api-high-risk", "`topup`", []), item("api-high-risk", "`voucher-topup`", [])), false);
  // Security: the category name alone is not enough.
  assert.equal(sameFinding(item("security", "Client-side trust SEC-01", ["A.kt", "B.swift"]), item("security", "Client-side trust SEC-02", ["C.kt", "D.swift"])), false);
  assert.equal(sameFinding(item("security", "Sensitive data exposure SEC-01", ["A.kt", "B.swift"]), item("security", "Sensitive data exposure SEC-03", ["A.kt", "B.swift"])), true);
  assert.equal(sameFinding(item("security", "Cryptography SEC-01", ["A.kt"], { rule: "SR-CRYPTO-001" }), item("security", "Cryptography SEC-04", ["A.kt"], { rule: "SR-NET-002" })), false);
});

test("code checks: only fixes the new code shows count, only problems the earlier code lacked are new, health counts what the audits missed", () => {
  const before = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["a.kt"], "Timeout fallback"), finding("BL-02", "Medium", ["b.kt"], "Session expiry")])]);
  // Both dropped from the report; two new rows reported.
  const after = run("r2", "2026-11-02", [module("pay", [finding("BL-01", "High", ["c.kt"], "Card brand mapping"), finding("BL-02", "Low", ["d.kt"], "Toast copy")])]);
  const t = computeTrajectory(after, [before], allChanged);
  assert.equal(t.trendScore, 5 + 3 - 5 - 1);
  applyFixCheck(t, new Map([
    ["Pay BL-01", { verdict: "fixed" as const, reason: "gone" }],
    ["Pay BL-02", { verdict: "code_unchanged" as const, reason: "same code" }],
  ]));
  applyNewCheck(t, new Map([
    ["Pay BL-01|Card brand mapping", { verdict: "existed" as const, reason: "already there" }],
    ["Pay BL-02|Toast copy", { verdict: "cant_tell" as const, reason: "unclear" }],
  ]));
  const m = t.modules[0];
  assert.deepEqual([m.problems.fixed.map((r) => r.id), m.problems.notFixed?.map((r) => r.id)], [["BL-01"], ["BL-02"]]);
  assert.deepEqual([m.problems.added.map((r) => r.id), m.problems.existedBefore?.map((r) => r.id)], [["BL-02"], ["BL-01"]]);
  assert.equal(m.newProblems, 1);
  assert.equal(t.trendScore, 5 - 1); // fixed High − new Low ("can't tell" stays new)
  assert.equal(t.result, "GAIN");
  checkedHealth(t);
  // 7 Nov audit: 100 − 10 − 4 = 86, missed the existing High (10) → 76. Now: 100 − 10 − 1 = 89, missed the unfixed Medium (4) → 85.
  assert.deepEqual([m.checkedScoreBefore, m.checkedScoreAfter], [76, 85]);
  assert.deepEqual([t.checkedHealthBefore, t.checkedHealthAfter], [76, 85]);
  assert.deepEqual(m.history.map((point) => point.score), [76, 85]);
});
