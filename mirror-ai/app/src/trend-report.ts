/**
 * The trend report: one self-contained HTML page with the detail behind the
 * trend email (trajectory.json), in the same design as parity-report.html
 * (public/report-ui.css and the report-ui.ts building blocks).
 *
 * Tabs: Overview (cards, what happened, fix first, health over time),
 * Sections, New, Fixed, Hotspots (files with the most
 * open problems, open the longest).
 *
 *   node --experimental-strip-types src/trend-report.ts <trajectory.json> [--out trend-report.html]
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { card, cardHead, esc, headerMetaHtml, notice, REPORT_EXTRA_CSS, secHead, sevClass, statBar } from "./report-ui.ts";
import { appLabel, sprintOf } from "./trajectory-email.ts";
import { platformOf, SEVERITY_WEIGHTS, severityWeight, type JudgedRow, type ModuleTrend, type OpenRow, type ProblemRow, type Trajectory } from "./trajectory.ts";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SECURITY_KEY = "appwidesecurity";
const SEVERITY_RANK: Record<string, number> = { Critical: 0, High: 1, Medium: 2, Low: 3, Info: 4 };

type Tone = "positive" | "negative" | "neutral";

/** New since the last report (scored): added, plus "changed" (same area, different behaviour now). */
const newRowsOf = (module: ModuleTrend): ProblemRow[] => [...module.problems.added, ...(module.problems.changed ?? [])];
/** Already reported before (not scored): still open, back from an older report, or matched by the logic check. */
const oldRowsOf = (module: ModuleTrend): ProblemRow[] => [...module.problems.stillOpen, ...module.problems.cameBack, ...(module.problems.seenBefore ?? []), ...(module.problems.notFixed ?? []), ...(module.problems.existedBefore ?? [])];
const NOT_FIXED_TAG: Record<string, string> = { code_unchanged: "code unchanged", still_there: "still in code", cant_tell: "can't tell" };
const EXISTED_TAG: Record<string, string> = { code_unchanged: "code unchanged", existed: "already in earlier code" };
/** Health before → after, code-checked when the checks ran, with the audit's own numbers alongside. */
function healthOf(module: ModuleTrend): { text: string; audit: string } | null {
  if (module.scoreBefore === null || module.scoreAfter === null) return null;
  const audit = `${Math.round(module.scoreBefore)} → ${Math.round(module.scoreAfter)}`;
  if (module.checkedScoreBefore == null || module.checkedScoreAfter == null) return { text: audit, audit: "" };
  const text = `${Math.round(module.checkedScoreBefore)} → ${Math.round(module.checkedScoreAfter)}`;
  return { text, audit: text === audit ? "" : audit };
}
const isSection = (module: ModuleTrend) => module.key !== "miscellaneous" && module.key !== SECURITY_KEY;
const labelOf = (module: ModuleTrend) => (module.key === SECURITY_KEY ? "App-wide Security" : module.label);
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** A signed score: +7, −3, 0. */
const signed = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value)}`;
const RESULT_WORD = { GAIN: "Gain", LOSS: "Loss", STABLE: "Stable", NOT_ASSESSED: "Not assessed" } as const;
const base = (file: string) => file.split("/").pop() ?? file;
const bySeverity = (a: ProblemRow, b: ProblemRow) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.section.localeCompare(b.section);
const typeLabel = (kind: string) => (kind === "business-logic" ? "Logic" : kind === "ui-divergent" ? "UI" : kind === "security" ? "Security" : "API");
const cleanArea = (row: ProblemRow) => (row.area.endsWith(row.id) ? row.area.slice(0, -row.id.length).trim() : row.area);
const sectionWord = (count: number) => (count === 1 ? "section" : "sections");

function day(iso: string | null | undefined, year = false): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}), timeZone: "Asia/Kolkata" });
}

/** A stat card with a light glass tint by meaning: positive (green), negative (red) or neutral (grey-blue). Text stays the report navy. */
function glassStat(label: string, value: string | number, sub: string, tone: Tone, extra = "", info = ""): string {
  return `<div class="stat-card glass glass-${tone}${extra ? ` ${extra}` : ""}"><div class="stat-label">${esc(label)}${info}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></div>`;
}

/** A small ⓘ that shows a short note on hover or keyboard focus (tap on touch screens). */
function infoTip(html: string): string {
  return `<span class="info-tip" tabindex="0" role="button" aria-label="More info"><svg class="info-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.6" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="10" cy="6.3" r="1.05" fill="currentColor"/><path d="M10 9v5.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><span class="info-pop" role="tooltip">${html}</span></span>`;
}

const countBy = (values: string[]) =>
  [...values.reduce((map, value) => map.set(value, (map.get(value) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);

/** What this run fixed best, by security pattern, API endpoint and logic section, as one sentence. */
function fixedInfo(fixed: ProblemRow[]): string {
  const security = fixed.filter((row) => row.kind === "security");
  const api = fixed.filter((row) => row.kind.startsWith("api"));
  const logic = fixed.filter((row) => row.kind === "business-logic" || row.kind === "ui");
  const pattern = (row: ProblemRow) => row.area.replace(/\s+(SEC|BL|UI)-\d+[a-z]*$/i, "").replace(/\s+App-wide$/i, "").trim();
  const endpoint = (row: ProblemRow) => (/`([^`]+)`/.exec(row.area)?.[1] ?? row.area).trim();
  // One plain sentence of the strongest fixes, by kind: top security patterns, API endpoint, logic sections.
  const join = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
  const top = (values: string[], max: number) => countBy(values.filter((name) => name && name !== "None")).slice(0, max).map(([name]) => name);
  const groups = [
    [top(security.map(pattern), 2).map((name) => `<b>${esc(name)}</b>`), "security issues"],
    [top(api.map(endpoint), 1).map((name) => `<code>${esc(name)}</code>`), "API problems"],
    [top(logic.map((row) => row.section), 2).map((name) => `<b>${esc(name)}</b>`), "logic problems"],
  ] as const;
  const parts = groups.filter(([names]) => names.length).map(([names, noun]) => `${join([...names])} ${noun}`);
  return parts.length ? `Current app performed well in fixing ${join(parts)}.` : "No problems were fixed since the last check.";
}

function changeBadge(module: ModuleTrend): string {
  if (module.failed) return `<span class="badge badge-potential">Not assessed · didn't finish</span>`;
  if (module.firstCheck) return `<span class="badge badge-potential">Not assessed · first check</span>`;
  const score = module.trendScore ?? 0;
  const head = module.result === "GAIN" ? `<span class="badge badge-up">▲ ${signed(score)} Gain</span>` : module.result === "LOSS" ? `<span class="badge badge-down">▼ ${signed(score)} Loss</span>` : `<span class="badge badge-same">● 0 Stable</span>`;
  return `${head}${module.noCodeChange ? `<span class="badge badge-same">No code change</span>` : ""}`;
}

/** The section's score as a sum: Fixed − New = score. */
function calcLine(module: ModuleTrend): string {
  if (module.trendScore === null) return "";
  const part = (label: string, points: number, count: number) => `<span class="calc-part">${label} <b>${points}</b> <span class="calc-n">(${plural(count, "problem")})</span></span>`;
  return `<div class="calc-line">${part("Fixed", module.resolvedImpact, module.problems.fixed.length)}<span class="calc-op">−</span>${part("New", module.newImpact, newRowsOf(module).length)}<span class="calc-op">=</span><span class="calc-part calc-total calc-${module.result.toLowerCase()}"><b>${signed(module.trendScore)}</b> ${RESULT_WORD[module.result]}</span></div>`;
}

/** The file most new problems sit in, when at least two share it. */
function mainFile(rows: ProblemRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) for (const file of new Set(row.files.map(base))) counts.set(file, (counts.get(file) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 2 ? top[0] : null;
}

function sectionSentence(module: ModuleTrend): string {
  const label = labelOf(module);
  if (module.failed) return `<b>${esc(label)}</b>: the check didn't finish, so there is nothing to compare.`;
  if (module.firstCheck) return `<b>${esc(label)}</b>: first check, nothing to compare yet.`;
  const h = healthOf(module);
  const health = h ? ` Health ${h.text}.` : "";
  const fresh = newRowsOf(module);
  const file = mainFile(fresh);
  const facts = `${module.problems.fixed.length} fixed, ${fresh.length} new${file && module.result === "LOSS" ? ` (mostly in <code>${esc(file)}</code>)` : ""}, ${oldRowsOf(module).length} old`;
  const quiet = module.noCodeChange ? " No code changed, so these differences come from the checker." : "";
  const score = signed(module.trendScore ?? 0);
  if (module.result === "GAIN") return `<b>${esc(label)}</b> <b>gained (▲ ${score})</b>: ${facts}.${health}${quiet}`;
  if (module.result === "LOSS") return `<b>${esc(label)}</b> <b>lost (▼ ${score})</b>: ${facts}.${health}${quiet}`;
  return `<b>${esc(label)}</b> is <b>stable (0)</b>: ${facts}.${health}${quiet}`;
}

function fileList(files: string[], platform: "android" | "ios"): string {
  const mine = files.filter((file) => platformOf(file) === platform || (platform === "android" && platformOf(file) === "other"));
  if (mine.length === 0) return `<span class="none-label">No ${platform === "android" ? "Android" : "iOS"} file cited.</span>`;
  return mine.map((file) => `<span class="path" translate="no">${esc(file)}</span>`).join("");
}

function filesSplit(files: string[]): string {
  return `<div class="split-view"><div class="split-pane"><div class="split-label android"><span class="platform-dot"></span>Android</div><div class="split-code prose">${fileList(files, "android")}</div></div><div class="split-pane"><div class="split-label ios"><span class="platform-dot"></span>iOS</div><div class="split-code prose">${fileList(files, "ios")}</div></div></div>`;
}

function problemCard(id: string, row: ProblemRow, open: boolean, extraBadge = "", extraLine = ""): string {
  return card(
    id,
    cardHead(row.id, cleanArea(row)),
    `${extraBadge}<span class="badge ${sevClass(row.severity)}">${esc(row.severity)}</span><span class="badge badge-same">${esc(row.section)}</span>`,
    `<div class="impact-bar"><strong>Section:</strong> ${esc(row.section)} · <strong>Type:</strong> ${esc(typeLabel(row.kind))}${extraLine ? ` · ${extraLine}` : ""}</div>${filesSplit(row.files)}`,
    open,
  );
}

function problemCards(prefix: string, rows: ProblemRow[], empty: string, badge = ""): string {
  if (rows.length === 0) return notice(esc(empty), "✓");
  return [...rows].sort(bySeverity).map((row, i) => problemCard(`${prefix}-${i}`, row, i === 0, badge)).join("");
}

/** "High 5, Medium 3, Low 1" from the configured weights. */
function weightsText(): string {
  return ["high", "medium", "low"].map((key) => `${key[0].toUpperCase()}${key.slice(1)} ${SEVERITY_WEIGHTS[key]}`).join(", ");
}

/** One problem, with the points it adds to or takes from the score (none for old problems). */
function problemRow(row: ProblemRow, points: number | null): string {
  const tag =
    row.fixCheck && row.fixCheck.verdict !== "fixed"
      ? ` <span class="nf-tag" title="${esc(row.fixCheck.reason)}">not fixed · ${esc(NOT_FIXED_TAG[row.fixCheck.verdict])}</span>`
      : row.newCheck && EXISTED_TAG[row.newCheck.verdict]
        ? ` <span class="nf-tag" title="${esc(row.newCheck.reason)}">not new · ${esc(EXISTED_TAG[row.newCheck.verdict])}</span>`
        : "";
  return `<div class="mini-row"><span class="badge ${sevClass(row.severity)}">${esc(row.severity)}</span> ${esc(cleanArea(row))} <span class="mini-id">${esc(row.id)}</span>${tag}${
    points === null ? "" : `<span class="pts ${points > 0 ? "pts-up" : points < 0 ? "pts-down" : ""}">${signed(points)}</span>`
  }</div>`;
}

/** One section's problems in three columns: New and Fixed make the score; Old is not scored. */
function moveGrid(module: ModuleTrend): string {
  const p = module.problems;
  const fresh = newRowsOf(module);
  const old = oldRowsOf(module);
  const sum = (rows: ProblemRow[]) => rows.reduce((total, row) => total + severityWeight(row.severity), 0);
  const rows = (items: ProblemRow[], sign: 1 | -1 | null, empty: string) =>
    items.length ? [...items].sort(bySeverity).map((row) => problemRow(row, sign === null ? null : sign * severityWeight(row.severity))).join("") : `<span class="none-label">${esc(empty)}</span>`;
  const pane = (tone: Tone, label: string, count: number, points: string, body: string) =>
    `<div class="move-pane"><div class="split-label move-${tone}"><span class="platform-dot"></span>${label} · ${count}<span class="move-pts">${points}</span></div><div class="split-code prose">${body}</div></div>`;
  return `<div class="split-view move-grid">${[
    pane(fresh.length ? "negative" : "neutral", "New", fresh.length, signed(-sum(fresh)), rows(fresh, -1, "No new problems.")),
    pane(p.fixed.length ? "positive" : "neutral", "Fixed", p.fixed.length, signed(sum(p.fixed)), rows(p.fixed, 1, "Nothing fixed.")),
    pane("neutral", "Old", old.length, "not scored", rows(old, null, "No old problems.")),
  ].join("")}</div>`;
}

/** Every section's calculation in one table: new and fixed, by count and weighted impact. */
function scoreTable(trajectory: Trajectory): string {
  const newRows = (module: ModuleTrend) => newRowsOf(module).length;
  const line = (label: string, assessed: boolean, newCount: number, newImpact: number, fixedCount: number, fixedImpact: number, score: number | null, result: ModuleTrend["result"], bold = false) =>
    `<tr><td>${bold ? `<b>${esc(label)}</b>` : esc(label)}</td><td class="num">${assessed ? newCount : "—"}</td><td class="num">${assessed ? newImpact : "—"}</td><td class="num">${assessed ? fixedCount : "—"}</td><td class="num">${assessed ? fixedImpact : "—"}</td><td class="num"><b>${score === null ? "—" : signed(score)}</b></td><td><span class="result result-${result.toLowerCase()}">${RESULT_WORD[result]}</span></td></tr>`;
  const sections = trajectory.modules;
  const assessed = sections.filter((module) => module.trendScore !== null);
  const body = sections.map((module) => line(labelOf(module), module.trendScore !== null, newRows(module), module.newImpact, module.problems.fixed.length, module.resolvedImpact, module.trendScore, module.result)).join("");
  const foot = line("All sections", trajectory.trendScore !== null, assessed.reduce((n, m) => n + newRows(m), 0), trajectory.newImpact, assessed.reduce((n, m) => n + m.problems.fixed.length, 0), trajectory.resolvedImpact, trajectory.trendScore, trajectory.result, true);
  return `<details class="score-table-wrap"><summary>Trend score for every section (table)</summary><div class="table-scroll"><table class="hot-table score-table"><thead><tr><th>Section</th><th class="num">New</th><th class="num">New impact</th><th class="num">Fixed</th><th class="num">Fixed impact</th><th class="num">Trend score</th><th>Trend</th></tr></thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div></details>`;
}

/** Line chart of health over time, scaled to the data so the pattern shows, in the report palette. */
function chart(points: { date: string; score: number }[], small = false): string {
  if (points.length < 2) return small ? "" : `<p class="chart-empty">Health over time appears after two or more checks.</p>`;
  const recent = points.slice(-10);
  const W = small ? 300 : 760;
  const H = small ? 96 : 260;
  const L = small ? 26 : 44;
  const R = small ? 26 : 28;
  const T = small ? 20 : 28;
  const B = small ? 22 : 36;
  // y range: the data with some room, at least 20 points tall, on 5-point steps, inside 0..100.
  const values = recent.map((p) => p.score);
  let lo = Math.max(0, Math.floor((Math.min(...values) - 5) / 5) * 5);
  let hi = Math.min(100, Math.ceil((Math.max(...values) + 5) / 5) * 5);
  while (hi - lo < 20) {
    if (hi < 100) hi += 5;
    if (hi - lo < 20 && lo > 0) lo -= 5;
  }
  const x = (i: number) => L + (i * (W - L - R)) / (recent.length - 1);
  const y = (score: number) => T + ((hi - score) * (H - T - B)) / (hi - lo);
  // Big chart: round gridlines (every 5, 10, 20 or 25 points, at most 6 lines); the range snaps to them.
  const step = [5, 10, 20, 25].find((size) => Math.ceil(hi / size) - Math.floor(lo / size) <= 5) ?? 25;
  if (!small) {
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
  }
  const ticks = small ? [lo, hi] : Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, k) => lo + k * step);
  const grid = ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="c-grid"/><text x="${L - 8}" y="${y(v) + 4}" class="c-axis" text-anchor="end">${v}</text>`).join("");
  const area = `M${x(0)},${y(lo)} ${recent.map((p, i) => `L${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ")} L${x(recent.length - 1)},${y(lo)} Z`;
  const line = recent.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ");
  const dots = recent
    .map((p, i) => {
      const last = i === recent.length - 1;
      const first = i === 0;
      // Value above each point on the big chart; first and last only on the small one. Anchored so it never leaves the box.
      const label = !small || first || last ? `<text x="${x(i)}" y="${y(p.score) - (small ? 8 : 12)}" text-anchor="${first ? "start" : last ? "end" : "middle"}" class="c-value${last ? "" : " c-value-muted"}">${p.score}</text>` : "";
      return `<circle cx="${x(i)}" cy="${y(p.score)}" r="${last ? (small ? 4 : 6) : small ? 2.5 : 4}" class="c-dot${last ? " last" : ""}"><title>${esc(day(p.date, true))}: ${p.score}</title></circle>${label}`;
    })
    .join("");
  const labels = small
    ? `<text x="${x(0)}" y="${H - 4}" text-anchor="start" class="c-axis">${esc(day(recent[0].date))}</text><text x="${x(recent.length - 1)}" y="${H - 4}" text-anchor="end" class="c-axis">${esc(day(recent[recent.length - 1].date))}</text>`
    : recent.map((p, i) => `<text x="${x(i)}" y="${H - 10}" text-anchor="middle" class="c-axis">${esc(day(p.date))}</text>`).join("");
  return `<svg class="${small ? "spark" : "chart"}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Health over the last ${recent.length} checks, from ${recent[0].score} to ${recent[recent.length - 1].score}">${grid}<path d="${area}" class="c-area"/><path d="${line}" class="c-line"/>${dots}${labels}</svg>`;
}

/** The most serious new problems: Critical / High security first, then High. */
function fixFirst(trajectory: Trajectory): ProblemRow[] {
  const fresh = trajectory.modules.flatMap(newRowsOf);
  const picks: ProblemRow[] = [];
  for (const row of [...fresh.filter((item) => item.serious), ...fresh.filter((item) => item.severity === "High")].sort(bySeverity)) if (picks.length < 3 && !picks.includes(row)) picks.push(row);
  return picks;
}

/** Problems the logic check moved out of "new": each with the earlier finding it matched and why. */
function judgedCards(prefix: string, rows: JudgedRow[], empty: string, badge: string): string {
  if (rows.length === 0) return notice(esc(empty), "✓");
  return [...rows]
    .sort(bySeverity)
    .map((row, i) =>
      problemCard(`${prefix}-${i}`, row, i === 0, badge, `<strong>Earlier:</strong> ${esc(row.previous ?? "—")}<br><strong>Logic now:</strong> ${esc(row.logicNow)}<br><strong>Why:</strong> ${esc(row.reason)}`),
    )
    .join("");
}

export function renderTrendReport(trajectory: Trajectory): string {
  const app = appLabel(trajectory);
  const sprint = sprintOf(trajectory.androidBranch) ?? sprintOf(trajectory.iosBranch);
  const sections = trajectory.modules.filter(isSection);
  const scopeText = trajectory.scope === "modules" ? sections.map((module) => module.label).join(", ") : "Whole Project";
  const assessedModules = trajectory.modules.filter((module) => module.trendScore !== null);
  const added = assessedModules.flatMap(newRowsOf);
  const fixed = assessedModules.flatMap((module) => module.problems.fixed);
  const seenBefore = trajectory.modules.flatMap((module) => module.problems.seenBefore ?? []);
  const title = `${app}${sprint ? ` ${sprint}` : ""} Trend Report`;
  const since = trajectory.comparedWith ? `the ${day(trajectory.comparedWith)} check` : "the last check";

  // ---- overview cards: Change (fixed − new); Health / New / Fixed / Old
  const changeTone: Tone = trajectory.result === "GAIN" ? "positive" : trajectory.result === "LOSS" ? "negative" : "neutral";
  const total = trajectory.trendScore ?? 0;
  const changeValue = trajectory.firstCheck ? "First check" : `${trajectory.result === "GAIN" ? "▲" : trajectory.result === "LOSS" ? "▼" : "●"} ${signed(total)} ${RESULT_WORD[trajectory.result]}`;
  const changeSub = trajectory.firstCheck
    ? "nothing to compare yet"
    : `since ${since}${trajectory.scope === "modules" ? " (these sections)" : ""}: fixed ${trajectory.resolvedImpact} − new ${trajectory.newImpact}${trajectory.noCodeChange ? " · no code changed" : ""}`;
  const checkedHealth = trajectory.checkedHealthBefore != null && trajectory.checkedHealthAfter != null;
  const healthBefore = (checkedHealth ? trajectory.checkedHealthBefore : trajectory.healthBefore) ?? 0;
  const healthAfter = (checkedHealth ? trajectory.checkedHealthAfter : trajectory.healthAfter) ?? 0;
  const healthTone: Tone = trajectory.firstCheck ? "neutral" : healthAfter > healthBefore ? "positive" : healthAfter < healthBefore ? "negative" : "neutral";
  const code = trajectory.codeChanges;
  const codeTotal = code.android === null && code.ios === null ? null : (code.android ?? 0) + (code.ios ?? 0);
  const cards = `<div class="glass-rows">
<div class="glass-row one">${glassStat("Change", changeValue, changeSub, changeTone, "hero-card")}</div>
<div class="glass-row three">${[
    glassStat("New problems", added.length, `−${trajectory.newImpact} points`, added.length ? "negative" : "positive"),
    glassStat("Problems fixed", fixed.length, `+${trajectory.resolvedImpact} points`, fixed.length ? "positive" : "neutral", "", infoTip(fixedInfo(fixed))),
    checkedHealth
      ? glassStat("Health score", `${healthBefore} → ${healthAfter}`, `checked in code · the audits said ${trajectory.healthBefore ?? "—"} → ${trajectory.healthAfter ?? "—"}`, healthTone, "", infoTip("Starts from the earlier audit's score (100 minus points for every open problem), less the problems that audit missed but the earlier code already had. It then moves only by real fixes (up) and real new problems (down), as checked in the code. Problems dropped from the report without a fix, or rated differently this time, do not move it."))
      : glassStat("Health score", trajectory.firstCheck ? `${trajectory.healthAfter ?? "—"}` : `${trajectory.healthBefore ?? "—"} → ${trajectory.healthAfter ?? "—"}`, "audit score out of 100", healthTone, "", infoTip("The audit's own score for the code as it is now. It counts every open problem, so it can stay flat while the trend (fixed − new) moves.")),
  ].join("")}</div>
</div>`;

  const happened = [
    ...trajectory.modules.map(sectionSentence),
    ...(trajectory.wholeApp
      ? [
          `<b>Whole app</b>: ${
            trajectory.wholeApp.direction === "same" ? "stable (0)" : `${trajectory.wholeApp.direction === "better" ? "▲" : "▼"} ${signed(trajectory.wholeApp.trendScore)} ${trajectory.wholeApp.direction === "better" ? "gain" : "loss"}`
          } since the ${esc(day(trajectory.wholeApp.since))} full check (${plural(trajectory.wholeApp.notRechecked, "section")} not rechecked).`,
        ]
      : []),
    ...(codeTotal !== null && !trajectory.noCodeChange ? [`<b>Code</b>: ${code.android ?? "?"} Android and ${code.ios ?? "?"} iOS files changed since ${esc(since)}.`] : []),
  ];
  const picks = fixFirst(trajectory);
  const overview = `<section id="sec-overview" class="section">
${cards}
${secHead("What happened")}
<div class="notice happened"><span class="notice-icon">✎</span><ul>${happened.map((line) => `<li>${line}</li>`).join("")}</ul></div>
${secHead("Fix first")}
${picks.length ? picks.map((row, i) => problemCard(`fix-${i}`, row, i === 0, `<span class="badge badge-drift">New</span>`)).join("") : notice("Nothing urgent: no new High-severity problem.", "✓")}
${secHead("Health over time")}
<div class="stat-card chart-card">${chart(trajectory.healthHistory ?? [])}<div class="chart-caption">Average health of ${esc(scopeText === "Whole Project" ? "all sections" : scopeText)}, one point per day.</div></div>
${notice(
  `<strong>How the trend is worked out.</strong> Each problem weighs its severity: ${weightsText()}. <b>Trend score = fixed − new.</b> Only problems that are new since the last report and problems that were fixed count${trajectory.fixCheck ? " (a problem counts as fixed only when the new code shows it fixed)" : ""}. Problems reported before (still open, or back from an older report) do not count. Above 0 is a <b>Gain</b>, below 0 a <b>Loss</b>, 0 is <b>Stable</b>; a section with nothing to compare is <b>Not assessed</b>.${
    ` <a href="parity-report.html">Open the full parity report →</a>`
  }`,
  "ℹ",
)}
</section>`;

  // ---- sections
  const sectionCards = trajectory.modules
    .map((module, i) => {
      const h = healthOf(module);
      const health = h ? `<span class="badge badge-same">Health ${h.text}</span>` : "";
      const body = `<div class="impact-bar">${sectionSentence(module)}${module.baselineDate ? ` <span class="muted-note">Compared with ${esc(day(module.baselineDate))}.</span>` : ""}</div>
${module.history.length > 1 ? `<div class="spark-row"><span class="spark-label">Health over time</span>${chart(module.history, true)}</div>` : ""}
${calcLine(module)}
${moveGrid(module)}`;
      const chip = module.key === SECURITY_KEY ? "SECURITY" : module.scoreAfter !== null ? `${Math.round(module.checkedScoreAfter ?? module.scoreAfter)}/100` : "—";
      return card(`section-${i}`, cardHead(chip, labelOf(module)), `${changeBadge(module)}${health}`, body, i === 0);
    })
    .join("");
  const count = (result: "GAIN" | "STABLE" | "LOSS" | "NOT_ASSESSED") => trajectory.modules.filter((module) => module.result === result).length;
  const notAssessed = count("NOT_ASSESSED");
  const sectionsTab = `<section id="sec-sections" class="section">${statBar([
    glassStat("Sections checked", trajectory.modules.length, `${trajectory.totalSections && trajectory.scope === "modules" ? `of ${trajectory.totalSections} in the app` : scopeText}${notAssessed ? ` · ${notAssessed} not assessed` : ""}`, "neutral"),
    glassStat("Gain", count("GAIN"), sectionWord(count("GAIN")), count("GAIN") ? "positive" : "neutral"),
    glassStat("Stable", count("STABLE"), sectionWord(count("STABLE")), "neutral"),
    glassStat("Loss", count("LOSS"), sectionWord(count("LOSS")), count("LOSS") ? "negative" : "positive"),
  ])}${scoreTable(trajectory)}${sectionCards}</section>`;

  // ---- problem tabs
  const logicNote = trajectory.logicCheck && trajectory.logicCheck.status !== "skipped"
    ? notice(`Only problems introduced since the last check. Each one was checked <strong>by its logic</strong> against the earlier reports of this product (any section); the ones already reported before are left out and do not count.${trajectory.logicCheck.status !== "done" ? ` The check was ${esc(trajectory.logicCheck.status)}: ${esc(trajectory.logicCheck.note)}.` : ""}`, "ℹ")
    : "";
  const nc = trajectory.newCheck;
  const newNote = nc
    ? notice(`<strong>Checked against the earlier code.</strong> ${nc.checked} problems were reported for the first time. Only those the earlier code did not have count as new: <b>${nc.introduced}</b> introduced by a change, and ${nc.cantTell} that could not be told either way (counted as new to be safe). The other ${nc.existed + nc.codeUnchanged} were already in the earlier code (${nc.codeUnchanged} in code that did not change), so they do not count.${nc.note ? ` ${esc(nc.note)}` : ""}`, "ℹ")
    : "";
  const newCards = added.length
    ? [...added].sort(bySeverity).map((row, i) => problemCard(`new-${i}`, row, i === 0, `<span class="badge badge-drift">New</span>`, row.newCheck ? `<strong>${row.newCheck.verdict === "introduced" ? "Introduced by a change" : "Could not be told"}:</strong> ${esc(row.newCheck.reason)}${row.newCheck.evidence ? `<br><strong>Where:</strong> <span class="path-inline">${esc(row.newCheck.evidence)}</span>` : ""}` : "")).join("")
    : notice("No new problems since the last check.", "✓");
  const newTab = `<section id="sec-new" class="section">${secHead(`New problems · ${added.length}`)}${logicNote}${newNote}${newCards}</section>`;
  const fc = trajectory.fixCheck;
  const fixNote = fc
    ? notice(`<strong>Checked against the new code.</strong> ${fc.checked} problems from the last report were not reported this time. Only the <b>${fc.fixed}</b> the new code shows fixed count here. The other ${fc.checked - fc.fixed} do not count: ${fc.codeUnchanged} in code that did not change, ${fc.stillThere} still in the code, ${fc.cantTell} could not be confirmed.${fc.note ? ` ${esc(fc.note)}` : ""}`, "ℹ")
    : "";
  const fixedCards = fixed.length
    ? [...fixed].sort(bySeverity).map((row, i) => problemCard(`fixed-${i}`, row, i === 0, `<span class="badge badge-up">Fixed</span>`, row.fixCheck ? `<strong>Fixed in code:</strong> ${esc(row.fixCheck.reason)}${row.fixCheck.evidence ? `<br><strong>Where:</strong> <span class="path-inline">${esc(row.fixCheck.evidence)}</span>` : ""}` : "")).join("")
    : notice("Nothing fixed since the last check.", "✓");
  const fixedTab = `<section id="sec-fixed" class="section">${secHead(`Fixed since last check · ${fixed.length}`).replace("</h2>", `${infoTip(fixedInfo(fixed))}</h2>`)}${fixNote}${fixedCards}</section>`;
  // ---- hotspots
  const hotRows = trajectory.hotspots
    .map(
      (spot) =>
        `<tr><td class="td-path" translate="no" title="${esc(spot.file)}">${esc(base(spot.file))}<div class="hot-dir">${esc(spot.file.split("/").slice(0, -1).join("/"))}</div></td><td>${
          spot.platform === "ios" ? "iOS" : spot.platform === "android" ? "Android" : "—"
        }</td><td class="num">${spot.open}</td><td class="num">${spot.big ? `<span class="badge badge-high">${spot.big}</span>` : "0"}</td></tr>`,
    )
    .join("");
  const longest = trajectory.longestOpen
    .map((row: OpenRow, i) => problemCard(`old-${i}`, row, i === 0, `<span class="badge badge-potential">Open since ${esc(day(row.since))}</span>`, `<strong>Found in:</strong> ${row.checks} checks`))
    .join("");
  const hotTab = `<section id="sec-hot" class="section">
${secHead("Files with the most open problems")}
${hotRows ? `<div class="api-table-wrap"><table class="hot-table"><thead><tr><th>File</th><th>Platform</th><th class="num">Open problems</th><th class="num">High</th></tr></thead><tbody>${hotRows}</tbody></table></div>` : notice("No open problem cites a file.", "✓")}
${secHead("Open the longest")}
${longest || notice("No problem has stayed open across several checks.", "✓")}
</section>`;

  const tabs = [
    { key: "overview", label: "Overview", count: "", hot: false },
    { key: "sections", label: "Sections", count: String(trajectory.modules.length), hot: false },
    { key: "new", label: "New", count: String(added.length), hot: added.length > 0 },
    { key: "fixed", label: "Fixed", count: String(fixed.length), hot: false },
    { key: "hot", label: "Hotspots", count: "", hot: false },
  ];
  const meta = {
    app: trajectory.app,
    market: trajectory.market,
    androidBranch: trajectory.androidBranch ?? undefined,
    iosBranch: trajectory.iosBranch ?? undefined,
    date: trajectory.date,
    jiraKey: trajectory.jiraKey ?? undefined,
    jiraUrl: trajectory.jiraUrl ?? undefined,
  };
  const css = readFileSync(path.join(projectRoot, "public/report-ui.css"), "utf8");
  const extraCss = `
  .badge-up { background: #e3f3e8; color: var(--text-primary); border-color: transparent; }
  .badge-down { background: #fbe6e4; color: var(--text-primary); border-color: transparent; }
  .hero { padding-bottom: 56px; }
  .hero h1 { overflow-wrap: anywhere; }
  .happened ul { margin: 0; padding-left: 18px; } .happened li { margin: 6px 0; line-height: 1.55; }
  .happened code, .impact-bar code { font-family: var(--mono); font-size: 13px; background: rgba(26,61,99,0.08); padding: 1px 6px; border-radius: 6px; }
  /* glass cards: light tint by meaning, compact, the report's standard shadow and navy text */
  .glass-rows { display: grid; gap: 12px; margin-bottom: 40px; }
  .glass-row { display: grid; gap: 12px; }
  .glass-row.one { grid-template-columns: 1fr; }
  .glass-row.four { grid-template-columns: repeat(4, 1fr); }
  .glass-row.two { grid-template-columns: repeat(2, 1fr); }
  .glass-row.three { grid-template-columns: repeat(3, 1fr); }
  @media (max-width: 900px) { .glass-row.four { grid-template-columns: 1fr 1fr; } .glass-row.three { grid-template-columns: 1fr; } }
  @media (max-width: 560px) { .glass-row.four, .glass-row.three, .glass-row.two { grid-template-columns: 1fr; } }
  .glass-positive { --g1: rgba(46,170,98,0.13);  --g2: rgba(46,170,98,0.04);  --gb: rgba(46,170,98,0.22); }
  .glass-negative { --g1: rgba(226,74,62,0.13);  --g2: rgba(226,74,62,0.04);  --gb: rgba(226,74,62,0.22); }
  .glass-neutral  { --g1: rgba(74,127,167,0.12); --g2: rgba(74,127,167,0.03); --gb: rgba(74,127,167,0.20); }
  .stat-bar { gap: 12px; margin-bottom: 40px; }
  .stat-card.glass {
    padding: 16px 20px 14px; border-radius: 16px;
    background: linear-gradient(135deg, var(--g1) 0%, var(--g2) 60%, rgba(255,255,255,0.85) 100%);
    border: 1px solid var(--gb);
    box-shadow: 0 2px 4px rgba(10,25,49,0.04), 0 12px 32px rgba(10,25,49,0.07); /* same as .stat-card / .diff-card in report-ui.css */
    -webkit-backdrop-filter: blur(14px) saturate(150%); backdrop-filter: blur(14px) saturate(150%);
  }
  .stat-card.glass .stat-label { font-size: 13px; color: var(--text-primary); }
  .stat-card.glass .stat-value { font-size: 30px; line-height: 1.1; margin: 4px 0 2px; }
  .stat-card.glass .stat-sub { font-size: 12px; color: var(--text-tertiary); }
  .stat-card.glass.hero-card { display: flex; align-items: baseline; justify-content: center; flex-wrap: wrap; gap: 4px 14px; padding: 16px 24px; text-align: center; }
  .stat-card.glass.hero-card .stat-value { font-size: clamp(30px, 4vw, 40px); margin: 0; letter-spacing: -0.02em; }
  .stat-card.glass.hero-card .stat-sub { font-size: 15px; }
  /* charts */
  .chart-card { padding: 24px 24px 16px; margin-bottom: 32px; }
  .chart { width: 100%; height: auto; display: block; }
  .spark { width: 300px; max-width: 100%; height: auto; }
  .c-value-muted { fill: var(--text-tertiary); font-size: 12px; font-weight: 600; }
  .c-grid { stroke: rgba(26,61,99,0.12); stroke-width: 1; }
  .c-axis { fill: var(--text-tertiary); font-size: 12px; font-family: var(--sans); }
  .c-area { fill: rgba(74,127,167,0.12); }
  .c-line { fill: none; stroke: var(--paytm); stroke-width: 2.5; stroke-linejoin: round; stroke-linecap: round; }
  .c-dot { fill: #F6FAFD; stroke: var(--paytm); stroke-width: 2; } .c-dot.last { fill: var(--paytm-dark); stroke: var(--paytm-dark); }
  .c-value { fill: var(--text-primary); font-size: 14px; font-weight: 700; font-family: var(--sans); }
  .chart-caption, .chart-empty { color: var(--text-tertiary); font-size: 13px; margin: 8px 0 0; }
  .spark-row { display: flex; align-items: center; gap: 16px; margin: 20px 32px 0; flex-wrap: wrap; }
  @media (max-width: 800px) { .spark-row { margin: 16px 20px 0; } }
  .spark-label { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--text-tertiary); }
  .mini-row { padding: 6px 0; border-bottom: 1px solid rgba(26,61,99,0.08); font-size: 14px; } .mini-row:last-child { border-bottom: 0; }
  .mini-id, .muted-note { color: var(--text-tertiary); font-size: 12px; }
  /* section problems: New │ Fixed │ Old */
  .split-view.move-grid { grid-template-columns: repeat(3, minmax(0,1fr)); gap: 1px; background: rgba(26,61,99,0.14); }
  .move-pts { margin-left: auto; letter-spacing: 0; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .nf-tag { display: inline-block; margin-left: 6px; padding: 0 8px; border-radius: 999px; font: 600 11px var(--sans); color: var(--text-tertiary); background: rgba(74,127,167,0.12); white-space: nowrap; }
  .path-inline { font: 12px var(--mono); overflow-wrap: anywhere; }
  .pts { float: right; margin-left: 8px; font: 600 12px var(--mono); color: var(--text-tertiary); }
  .pts-up { color: #1f7a45; } .pts-down { color: #b3372d; }
  .calc-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; margin: 16px 32px 0; font-size: 14px; color: var(--text-primary); }
  @media (max-width: 800px) { .calc-line { margin: 14px 20px 0; } }
  .calc-part b { font-size: 16px; font-variant-numeric: tabular-nums; }
  .calc-n { color: var(--text-tertiary); font-size: 12px; }
  .calc-op { color: var(--text-tertiary); font-weight: 600; }
  .calc-total { padding: 2px 10px; border-radius: 999px; background: rgba(74,127,167,0.12); }
  .calc-total.calc-gain { background: #e3f3e8; } .calc-total.calc-loss { background: #fbe6e4; }
  .calc-open { margin-left: auto; color: var(--text-tertiary); font-size: 12px; }
  .score-table-wrap { margin: 0 0 28px; border: 1px solid var(--border); border-radius: 16px; background: var(--bg-panel); }
  .score-table-wrap summary { cursor: pointer; padding: 14px 20px; font-weight: 600; color: var(--text-primary); }
  .table-scroll { overflow-x: auto; padding: 0 8px 12px; }
  .score-table td, .score-table th { white-space: nowrap; }
  .score-table tfoot td { border-top: 2px solid var(--border); }
  .result { display: inline-block; padding: 1px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(74,127,167,0.12); }
  .result-gain { background: #e3f3e8; } .result-loss { background: #fbe6e4; }
  .move-pane { background: #f6fafd; display: flex; flex-direction: column; min-width: 0; }
  .move-pane .split-label { background: #F6FAFD; color: #1A3D63; flex-wrap: wrap; row-gap: 2px; letter-spacing: 0.05em; } .move-pane .platform-dot { flex-shrink: 0; }
  .move-pane .split-code { flex: 1; font-family: var(--sans); }
  .move-pane .mini-row { font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
  .move-positive .platform-dot { background: #2eaa62; }
  .move-negative .platform-dot { background: #e24a3e; }
  .move-neutral .platform-dot { background: var(--paytm); }
  .move-delta { font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--text-tertiary); }
  @media (max-width: 900px) { .split-view.move-grid { grid-template-columns: minmax(0,1fr); } }
    .info-tip { position: relative; display: inline-flex; align-items: center; justify-content: center; margin-left: 6px; padding: 2px; border-radius: 50%; color: var(--text-tertiary); cursor: pointer; vertical-align: middle; transition: color .15s; }
  .info-icon { width: 15px; height: 15px; display: block; }
  .info-tip:hover, .info-tip:focus-visible { color: var(--text-primary); }
  .info-tip:focus { outline: none; }
  .info-tip:focus-visible { outline: 2px solid var(--paytm); outline-offset: 2px; }
  /* Shown on hover/focus; hidden with a short delay and a hover bridge over the gap, so the pointer can move into it. */
  .info-pop { position: absolute; z-index: 50; top: calc(100% + 10px); left: -14px; width: min(320px, calc(100vw - 32px)); padding: 12px 14px; border-radius: 12px; background: var(--bg-panel); color: var(--text-primary); border: 1px solid var(--border); box-shadow: 0 10px 30px rgba(0,0,0,.16); font: normal 400 13px/1.55 var(--sans); text-align: left; white-space: normal; cursor: auto;
    opacity: 0; visibility: hidden; transform: translateY(-4px); transition: opacity .16s ease, transform .16s ease, visibility 0s linear .3s; }
  .info-pop::before { content: ""; position: absolute; left: 0; right: 0; top: -12px; height: 12px; }
  .info-pop code { font: 12px var(--mono); }
  .info-tip:hover .info-pop, .info-tip:focus-within .info-pop { opacity: 1; visibility: visible; transform: none; transition-delay: 0s; }
  .stat-card:has(.info-tip:hover), .stat-card:has(.info-tip:focus), .sec-head:has(.info-tip:hover), .sec-head:has(.info-tip:focus) { position: relative; z-index: 60; }
  .hot-table { width: 100%; border-collapse: collapse; font-size: 14px; }
  .hot-table th { text-align: left; font-size: 12px; font-weight: 600; color: var(--text-tertiary); padding: 10px 14px; border-bottom: 1px solid var(--border); }
  .hot-table td { padding: 12px 14px; border-bottom: 1px solid rgba(26,61,99,0.08); vertical-align: top; }
  .hot-table .num { text-align: right; } .hot-dir { font-size: 11px; color: var(--text-tertiary); overflow-wrap: anywhere; margin-top: 2px; }
  `;
  const script = `
function toggleCard(id) { const c = document.getElementById(id); const open = c.classList.toggle('open'); c.querySelector('.diff-card-head').setAttribute('aria-expanded', open); }
const TABS = ${JSON.stringify(tabs.map((tab) => tab.key))};
function route() {
  let tab = location.hash.slice(1); if (!TABS.includes(tab)) tab = TABS[0];
  document.querySelectorAll('.tab-btn').forEach(b => { const on = b.dataset.key === tab; b.classList.toggle('active', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.querySelectorAll('.section').forEach(s => s.classList.toggle('active', s.id === 'sec-' + tab));
}
// Opening another tab starts at the top of the page, not at the old scroll position.
window.addEventListener('hashchange', () => { route(); window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); });
route();
`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#0a1931">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
${css}
${REPORT_EXTRA_CSS}
${extraCss}
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to Main Content</a>
<header class="site-header">
  <div class="header-inner">
    <p class="header-brand"><span class="brand-dot" aria-hidden="true"></span><span>${esc(app)} · Trend Report</span></p>
    <div class="header-meta" aria-label="Audit details">${headerMetaHtml(meta)}</div>
  </div>
</header>
<section class="hero">
  <h1>${esc(title)}</h1>
</section>
<nav class="nav-tabs" aria-label="Trend sections">
<div class="nav-tabs-inner">${tabs
    .map((tab) => `<button class="tab-btn" data-key="${tab.key}" onclick="location.hash='${tab.key}'">${esc(tab.label)}${tab.count ? ` <span class="tab-count${tab.hot ? " has-high" : ""}">${esc(tab.count)}</span>` : ""}</button>`)
    .join("")}</div>
</nav>
<main class="main" id="main-content" tabindex="-1">
${overview}
${sectionsTab}
${newTab}
${fixedTab}
${hotTab}
</main>
<script>${script}</script>
</body>
</html>
`;
}

export function main(argv: string[]): number {
  const file = argv[0];
  if (!file) {
    console.error("usage: trend-report.ts <trajectory.json> [--out trend-report.html]");
    return 2;
  }
  const html = renderTrendReport(JSON.parse(readFileSync(file, "utf8")) as Trajectory);
  const index = argv.indexOf("--out");
  if (index >= 0 && argv[index + 1]) writeFileSync(argv[index + 1], html);
  else process.stdout.write(html);
  return 0;
}

const entry = (() => {
  try {
    return pathToFileURL(realpathSync(process.argv[1] ?? "")).href;
  } catch {
    return "";
  }
})();
if (import.meta.url === entry) process.exitCode = main(process.argv.slice(2));
