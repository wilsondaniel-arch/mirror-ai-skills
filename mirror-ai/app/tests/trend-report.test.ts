import assert from "node:assert/strict";
import test from "node:test";
import type { Finding, ModuleSummary, ReportSummary } from "../src/report-summary.ts";
import { renderTrendReport } from "../src/trend-report.ts";
import { computeTrajectory, type Run } from "../src/trajectory.ts";

const finding = (id: string, severity: Finding["severity"], files: string[], area: string): Finding => ({
  kind: "business-logic",
  id,
  area,
  severity,
  confidence: "Confirmed",
  weight: { High: 10, Medium: 4, Low: 1 }[severity],
  files,
  fingerprint: `fp-${id}-${files.join(",")}`,
});
const module = (key: string, findings: Finding[]): ModuleSummary => ({
  key,
  label: key.charAt(0).toUpperCase() + key.slice(1),
  miscellaneous: false,
  findings,
  counts: { high: 0, highConfirmed: 0, medium: 0, low: 0, apiDrift: 0, uiDivergent: 0, hardcodedCopy: 0 },
  coverage: 1,
  incompleteSections: [],
  score: 100 - findings.reduce((s, f) => s + f.weight, 0),
  status: "green",
});
const run = (folder: string, date: string, modules: ModuleSummary[]): Run => ({
  folder,
  meta: {
    app: "caribbean",
    date,
    scope: "modules",
    android: { commit: `a-${date}`, branch: "caribbean/release/sprint-21" },
    ios: { commit: `i-${date}`, branch: "caribbean/release/sprint-21" },
    jiraKey: "TER-1",
    reportUrl: "https://example/r.html",
  },
  summary: { version: 1, modules, totals: {} as ReportSummary["totals"], score: null, status: "green" },
});
const changed = () => new Set(["app/src/Pay.kt", "Pay.swift"]);

test("the trend report uses the parity report design and shows the trend detail", () => {
  const old = finding("BL-01", "Medium", ["app/src/Pay.kt"], "Due date source");
  const first = run("r1", "2026-11-01", [module("pay", [old, finding("BL-02", "High", ["Pay.swift"], "Card delete guard")])]);
  const second = run("r2", "2026-11-05", [module("pay", [old, finding("BL-03", "High", ["app/src/Pay.kt", "Pay.swift"], "Wrong saved card")])]);
  const html = renderTrendReport(computeTrajectory(second, [first], changed, 35, "ws-test"));
  for (const part of ["site-header", "stat-card glass", "diff-card", "tab-btn", "<h1>Caribbean Sprint 21 Trend Report</h1>", "What happened", "Fix first", "Health over time", "Hotspots", "Open the longest", "Wrong saved card"])
    assert.ok(html.includes(part), `missing ${part}`);
  assert.match(html, /Card delete guard/); // fixed
  assert.match(html, /Open since 1 Nov/); // BL-01 open across both checks
});

test("the hero shows only the title, cards are tinted by meaning and text stays one colour", () => {
  const first = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["app/src/Pay.kt"], "Due date"), finding("BL-02", "High", ["Pay.swift"], "Card guard")])]);
  const second = run("r2", "2026-11-05", [module("pay", [finding("BL-02", "High", ["Pay.swift"], "Card guard")])]);
  const html = renderTrendReport(computeTrajectory(second, [first], changed, 35, "ws-test"));
  assert.doesNotMatch(html, /class="hero-sub"|Workspace ws-test|>Code changed</);
  assert.doesNotMatch(html, /Trend Report\.<\/h1>/);
  assert.match(html, /glass glass-positive hero-card/); // better
  assert.match(html, /glass glass-positive"><div class="stat-label">Problems fixed/); // one fixed
  assert.doesNotMatch(html, /Big issues open|Serious security|New serious|Big open|Came back ·/); // only New, Fixed and Old
  assert.match(html, /New · 0<span class="move-pts">0<\/span>.*Fixed · 1<span class="move-pts">\+5<\/span>.*Old · 1<span class="move-pts">not scored<\/span>/s);
  assert.doesNotMatch(html, /glass-shine|var\(--gt\)/);
});

test("the reports index shows the trend symbol and links it to trend-report.html", async () => {
  const { appIndex, trendSymbol } = await import("../src/reports-home.ts");
  assert.equal(trendSymbol({ direction: "better", percent: 10.7 }), "▲ 10.7%");
  assert.equal(trendSymbol({ direction: "worse", percent: -4.25 }), "▼ 4.3%");
  assert.equal(trendSymbol({ direction: "same", percent: 1 }), "●");
  assert.equal(trendSymbol({ direction: null, percent: null, firstCheck: true }), "●");
  assert.equal(trendSymbol({ direction: "better", percent: null, trendScore: 44 }), "▲ +44");
  assert.equal(trendSymbol({ direction: "worse", percent: null, trendScore: -6 }), "▼ −6");
  assert.equal(trendSymbol({ direction: "same", percent: null, trendScore: 0 }), "●");
  assert.equal(trendSymbol(undefined), null);
  const md = appIndex("caribbean", [
    { folder: "Caribbean-PAY-2026-11-27", run: { date: "2026-11-27T10:00:00Z", scope: "modules", modules: ["PAY"], branch: "caribbean/release/sprint-21" }, files: ["parity-report.html", "trend-report.html", "trajectory.json"], trend: { direction: "better", percent: 10.7 } },
    { folder: "Caribbean-PAY-2026-11-01", run: { date: "2026-11-01T10:00:00Z", scope: "modules", modules: ["PAY"], branch: "caribbean/release/sprint-21" }, files: ["parity-report.html"] },
  ]);
  assert.match(md, /\| Report name \| Trend \|/);
  assert.match(md, /\[▲ 10\.7%\]\(Caribbean-PAY-2026-11-27\/trend-report\.html\)/);
  assert.match(md, /\| \[Caribbean-PAY-2026-11-01\]\(Caribbean-PAY-2026-11-01\/\) \| — \|/);
});

test("the home index (all apps) has no Trend column; only the app index does", async () => {
  const { homeIndex } = await import("../src/reports-home.ts");
  const md = homeIndex([{ id: "caribbean", reports: [{ folder: "Caribbean-PAY-2026-11-27", run: { date: "2026-11-27T10:00:00Z", scope: "modules", modules: ["PAY"] }, files: ["parity-report.html", "trend-report.html"], trend: { direction: "better", percent: 10.7 } }] }]);
  assert.doesNotMatch(md, /Trend|▲/);
  assert.match(md, /\| App \| Report name \| Generated by \/ Assignee \|/);
});

test("switching tab or module scrolls back to the top of the page", async () => {
  const { renderReportUi } = await import("../src/report-ui.ts");
  const first = run("r1", "2026-11-01", [module("pay", [finding("BL-01", "High", ["Pay.kt"], "Due date")])]);
  const trend = renderTrendReport(computeTrajectory(run("r2", "2026-11-05", [module("pay", [])]), [first], changed));
  const parity = renderReportUi("# Business logic audit — Pay\n\n### 1. Business Logic Difference Matrix\n\n| ID | Business Area | Android Behavior | iOS Behavior | Business Impact | Severity | Confidence |\n|---|---|---|---|---|---|---|\n| BL-01 | Due date | a | b | c | High | Confirmed |\n").html;
  for (const html of [trend, parity]) assert.match(html, /addEventListener\('hashchange', \(\) => \{ route\(\);[^}]*window\.scrollTo\(\{ top: 0, left: 0, behavior: 'instant' \}\); \}\)/);
});

test("the Problems fixed tip is built from each run's own fixes, with no numbers", () => {
  const of = (kind: Finding["kind"], id: string, area: string): Finding => ({ ...finding(id, "High", ["app/src/Pay.kt"], area), kind, fingerprint: `fp-${kind}-${id}` });
  const tipFor = (before: ModuleSummary[], now: ModuleSummary[]) => {
    const trajectory = computeTrajectory(run("now", "2026-12-07T00:00:00Z", now), [run("prev", "2026-11-18T00:00:00Z", before)], changed);
    const html = renderTrendReport(trajectory);
    return (/<span class="info-pop"[^>]*>(.*?)<\/span><\/span>/.exec(html)?.[1] ?? "").replace(/<[^>]+>/g, "");
  };
  const a = tipFor(
    [{ ...module("shop", [of("business-logic", "BL-01", "Order total rounding"), of("business-logic", "BL-02", "Order id format")]), security: { findings: [{ id: "SEC-01", severity: "High", confidence: "Confirmed", domain: "WebView and embedded web", files: ["Pay.swift"], fingerprint: "fp-sec-01" }] } } as unknown as ModuleSummary],
    [module("shop", [])],
  );
  const b = tipFor([module("wallet", [of("api-drift", "API-1", "`wallet/balance` `BODY`")]), module("login", [of("business-logic", "BL-07", "OTP retry limit")])], [module("wallet", []), module("login", [])]);
  assert.equal(a, "Current app performed well in fixing WebView and embedded web security issues and Shop logic problems.");
  assert.equal(b, "Current app performed well in fixing wallet/balance API problems and Login logic problems.");
  assert.ok(!/\d/.test(a) && !/\d/.test(b));
});
