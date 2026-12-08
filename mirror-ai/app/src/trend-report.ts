/**
 * The trend report: one self-contained HTML page with the detail behind the
 * trend email (trajectory.json), in the same design as parity-report.html
 * (public/report-ui.css and the report-ui.ts building blocks).
 *
 * Tabs: Overview (cards, what happened, fix first, health over time),
 * Sections, New, Fixed, Old problems, Hotspots (problem mix, files with the most
 * open problems, open the longest).
 *
 *   node --experimental-strip-types src/trend-report.ts <trajectory.json> [--out trend-report.html]
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { card, cardHead, esc, headerMetaHtml, notice, REPORT_EXTRA_CSS, secHead, sevClass, statBar } from "./report-ui.ts";
import { appLabel, sprintOf } from "./trajectory-email.ts";
import { oldProblemsCount, platformOf, type JudgedRow, type ModuleTrend, type OpenRow, type ProblemRow, type Trajectory } from "./trajectory.ts";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const SECURITY_KEY = "appwidesecurity";
const SEVERITY_RANK: Record<string, number> = { Critical: 0, High: 1, Medium: 2, Low: 3, Info: 4 };
const TYPE_ORDER = ["Logic", "UI", "API", "Security"];

type Tone = "positive" | "negative" | "neutral";

const isSection = (module: ModuleTrend) => module.key !== "miscellaneous" && module.key !== SECURITY_KEY;
const labelOf = (module: ModuleTrend) => (module.key === SECURITY_KEY ? "App-wide Security" : module.label);
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const pct = (value: number, digits = 1) => `${Math.abs(value).toFixed(digits)}%`;
const base = (file: string) => file.split("/").pop() ?? file;
const bySeverity = (a: ProblemRow, b: ProblemRow) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.section.localeCompare(b.section);
const typeLabel = (kind: string) => (kind === "business-logic" ? "Logic" : kind === "ui-divergent" ? "UI" : kind === "security" ? "Security" : "API");
const cleanArea = (row: ProblemRow) => (row.area.endsWith(row.id) ? row.area.slice(0, -row.id.length).trim() : row.area);
/** Before → now where lower is better: fewer is positive, more is negative, unchanged is neutral. */
const lowerIsBetter = (before: number, now: number): Tone => (now < before ? "positive" : now > before ? "negative" : "neutral");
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
  if (module.failed) return `<span class="badge badge-potential">Didn't finish</span>`;
  if (module.firstCheck) return `<span class="badge badge-potential">First check</span>`;
  if (module.noCodeChange) return `<span class="badge badge-same">No code change</span>`;
  if (module.direction === "better") return `<span class="badge badge-up">▲ ${pct(module.percent!, 0)} better</span>`;
  if (module.direction === "worse") return `<span class="badge badge-down">▼ ${pct(module.percent!, 0)} worse</span>`;
  return `<span class="badge badge-same">● Same</span>`;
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
  if (module.noCodeChange) return `<b>${esc(label)}</b>: no code changed since the last check.`;
  const health = module.scoreBefore !== null && module.scoreAfter !== null ? ` Health ${Math.round(module.scoreBefore)} → ${Math.round(module.scoreAfter)}.` : "";
  const file = mainFile(module.problems.added);
  if (module.direction === "better") return `<b>${esc(label)}</b> got <b>better (▲ ${pct(module.percent!, 0)})</b>: ${module.fixed} fixed, ${module.newProblems} new.${health}`;
  if (module.direction === "worse")
    return `<b>${esc(label)}</b> got <b>worse (▼ ${pct(module.percent!, 0)})</b>: ${plural(module.newProblems, "new problem")}${file ? `, mostly in <code>${esc(file)}</code>` : ""}${module.cameBack ? `, ${module.cameBack} came back` : ""}.${health}`;
  return `<b>${esc(label)}</b> stayed about the same: ${module.fixed} fixed, ${module.newProblems} new.${health}`;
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

/** Line chart of health over time, in the report palette. */
function chart(points: { date: string; score: number }[], small = false): string {
  if (points.length < 2) return small ? "" : `<p class="chart-empty">Health over time appears after two or more checks.</p>`;
  const recent = points.slice(-10);
  const W = small ? 260 : 760;
  const H = small ? 70 : 240;
  const L = small ? 6 : 40;
  const R = small ? 22 : 24;
  const T = small ? 12 : 20;
  const B = small ? 8 : 36;
  const x = (i: number) => L + (i * (W - L - R)) / (recent.length - 1);
  const y = (score: number) => T + ((100 - score) * (H - T - B)) / 100;
  const grid = small
    ? ""
    : [0, 25, 50, 75, 100].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="c-grid"/><text x="${L - 10}" y="${y(v) + 4}" class="c-axis" text-anchor="end">${v}</text>`).join("");
  const area = `M${x(0)},${y(0)} ${recent.map((p, i) => `L${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ")} L${x(recent.length - 1)},${y(0)} Z`;
  const line = recent.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ");
  const dots = recent
    .map((p, i) => {
      const last = i === recent.length - 1;
      return `<circle cx="${x(i)}" cy="${y(p.score)}" r="${last ? (small ? 4 : 6) : small ? 2.5 : 4}" class="c-dot${last ? " last" : ""}"><title>${esc(day(p.date, true))}: ${p.score}</title></circle>${
        last ? `<text x="${x(i) + (small ? 6 : 0)}" y="${y(p.score) - (small ? 6 : 12)}" text-anchor="${small ? "start" : "middle"}" class="c-value">${p.score}</text>` : ""
      }`;
    })
    .join("");
  const labels = small ? "" : recent.map((p, i) => `<text x="${x(i)}" y="${H - 10}" text-anchor="middle" class="c-axis">${esc(day(p.date))}</text>`).join("");
  return `<svg class="${small ? "spark" : "chart"}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Health over the last ${recent.length} checks">${grid}<path d="${area}" class="c-area"/><path d="${line}" class="c-line"/>${dots}${labels}</svg>`;
}

function fixFirst(trajectory: Trajectory): { row: ProblemRow; tag: string }[] {
  const added = trajectory.modules.flatMap((module) => module.problems.added);
  const back = trajectory.modules.flatMap((module) => module.problems.cameBack);
  const picks: { row: ProblemRow; tag: string }[] = [];
  const push = (rows: ProblemRow[], tag: string) => {
    for (const row of [...rows].sort(bySeverity)) if (picks.length < 3 && !picks.some((pick) => pick.row === row)) picks.push({ row, tag });
  };
  push(back.filter((row) => row.serious), "Came back");
  push(added.filter((row) => row.serious), "New");
  push(back.filter((row) => row.severity === "High"), "Came back");
  push(added.filter((row) => row.severity === "High"), "New");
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
  const added = trajectory.modules.flatMap((module) => module.problems.added);
  const fixed = trajectory.modules.flatMap((module) => module.problems.fixed);
  const cameBack = trajectory.modules.flatMap((module) => module.problems.cameBack);
  const seenBefore = trajectory.modules.flatMap((module) => module.problems.seenBefore ?? []);
  const changedRows = trajectory.modules.flatMap((module) => module.problems.changed ?? []);
  const title = `${app}${sprint ? ` ${sprint}` : ""} Trend Report`;
  const since = trajectory.comparedWith ? `the ${day(trajectory.comparedWith)} check` : "the last check";

  // ---- overview cards: Change; Health / New / Fixed / Came back; Serious security / Big issues open
  const changeTone: Tone = trajectory.firstCheck || trajectory.noCodeChange || trajectory.direction === "same" ? "neutral" : trajectory.direction === "better" ? "positive" : "negative";
  const changeValue = trajectory.firstCheck
    ? "First check"
    : trajectory.noCodeChange
      ? "● No code change"
      : trajectory.direction === "same"
        ? "● About the same"
        : `${trajectory.direction === "better" ? "▲" : "▼"} ${pct(trajectory.percent!)}`;
  const changeSub = trajectory.firstCheck
    ? "nothing to compare yet"
    : trajectory.noCodeChange
      ? `since ${since}`
      : `${trajectory.direction === "worse" ? "worse" : trajectory.direction === "better" ? "better" : "about the same"} than ${since}${trajectory.scope === "modules" ? " (these sections)" : ""}`;
  const healthBefore = trajectory.healthBefore ?? 0;
  const healthAfter = trajectory.healthAfter ?? 0;
  const healthTone: Tone = trajectory.firstCheck ? "neutral" : healthAfter > healthBefore ? "positive" : healthAfter < healthBefore ? "negative" : "neutral";
  const big = trajectory.bigOpen - trajectory.bigOpenBefore;
  const code = trajectory.codeChanges;
  const codeTotal = code.android === null && code.ios === null ? null : (code.android ?? 0) + (code.ios ?? 0);
  const cards = `<div class="glass-rows">
<div class="glass-row one">${glassStat("Change", changeValue, changeSub, changeTone, "hero-card")}</div>
<div class="glass-row four">${[
    glassStat("Health score", trajectory.firstCheck ? `${trajectory.healthAfter ?? "—"}` : `${trajectory.healthBefore ?? "—"} → ${trajectory.healthAfter ?? "—"}`, "out of 100", healthTone),
    glassStat("New problems", trajectory.newProblems, "in code that changed", trajectory.newProblems ? "negative" : "positive"),
    glassStat("Problems fixed", trajectory.fixed, "gone since last check", trajectory.fixed ? "positive" : "neutral", "", infoTip(fixedInfo(trajectory.modules.flatMap((module) => module.problems.fixed)))),
    glassStat("Old problems", oldProblemsCount(trajectory), "already reported before", "neutral"),
  ].join("")}</div>
<div class="glass-row two">${[
    glassStat("Serious security", trajectory.newSerious, "new Critical / High", trajectory.newSerious ? "negative" : "positive"),
    glassStat(
      "Big issues open",
      trajectory.bigOpen,
      trajectory.firstCheck ? "High severity, open now" : big === 0 ? "same as last time" : `${Math.abs(big)} ${big < 0 ? "fewer" : "more"} than last time`,
      trajectory.bigOpen ? "negative" : "positive",
    ),
  ].join("")}</div>
</div>`;

  const happened = [
    ...sections.map(sectionSentence),
    ...trajectory.modules
      .filter((module) => module.key === SECURITY_KEY && module.percent !== null)
      .map((module) =>
        module.newSerious
          ? `<b>Security</b>: <b>${plural(module.newSerious, "new serious risk")}</b> in ${esc([...module.problems.added, ...module.problems.cameBack].filter((row) => row.serious).map(cleanArea).join(", "))}.`
          : sectionSentence(module),
      ),
    ...(trajectory.wholeApp
      ? [
          `<b>Whole app</b>: ${
            trajectory.wholeApp.direction === "same" ? "about the same" : `${trajectory.wholeApp.direction === "better" ? "▲" : "▼"} ${pct(trajectory.wholeApp.percent)} ${trajectory.wholeApp.direction}`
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
${picks.length ? picks.map((pick, i) => problemCard(`fix-${i}`, pick.row, i === 0, `<span class="badge ${pick.tag === "New" ? "badge-drift" : "badge-down"}">${esc(pick.tag)}</span>`)).join("") : notice("Nothing urgent: no new or returning High-severity problem.", "✓")}
${secHead("Health over time")}
<div class="stat-card chart-card">${chart(trajectory.healthHistory ?? [])}<div class="chart-caption">Average health of ${esc(scopeText === "Whole Project" ? "all sections" : scopeText)}, one point per day.</div></div>
${notice(
  `<strong>How to read this.</strong> ▲ better · ▼ worse · ● about the same. Bigger problems count more. A problem in code nobody changed is treated as checker noise, and a change under 5% may be noise too, so watch the trend over several checks.${
    ` <a href="parity-report.html">Open the full parity report →</a>`
  }`,
  "ℹ",
)}
</section>`;

  // ---- sections
  const sectionCards = trajectory.modules
    .map((module, i) => {
      const health = module.scoreBefore !== null && module.scoreAfter !== null ? `<span class="badge badge-same">Health ${Math.round(module.scoreBefore)} → ${Math.round(module.scoreAfter)}</span>` : "";
      const list = (rows: ProblemRow[], empty: string) =>
        rows.length
          ? [...rows].sort(bySeverity).map((row) => `<div class="mini-row"><span class="badge ${sevClass(row.severity)}">${esc(row.severity)}</span> ${esc(cleanArea(row))} <span class="mini-id">${esc(row.id)}</span></div>`).join("")
          : `<span class="none-label">${esc(empty)}</span>`;
      const body = `<div class="impact-bar">${sectionSentence(module)}${module.baselineDate ? ` <span class="muted-note">Compared with ${esc(day(module.baselineDate))}.</span>` : ""}</div>
${module.history.length > 1 ? `<div class="spark-row"><span class="spark-label">Health over time</span>${chart(module.history, true)}</div>` : ""}
<div class="split-view"><div class="split-pane"><div class="split-label android"><span class="platform-dot"></span>New problems · ${module.newProblems}</div><div class="split-code prose">${list(module.problems.added, "No new problems.")}</div></div><div class="split-pane"><div class="split-label ios"><span class="platform-dot"></span>Fixed · ${module.fixed}</div><div class="split-code prose">${list(module.problems.fixed, "Nothing fixed.")}</div></div></div>`;
      const chip = module.key === SECURITY_KEY ? "SECURITY" : module.scoreAfter !== null ? `${Math.round(module.scoreAfter)}/100` : "—";
      return card(`section-${i}`, cardHead(chip, labelOf(module)), `${changeBadge(module)}${health}`, body, i === 0);
    })
    .join("");
  const count = (direction: "better" | "same" | "worse") => sections.filter((module) => module.direction === direction).length;
  const sectionsTab = `<section id="sec-sections" class="section">${statBar([
    glassStat("Sections checked", sections.length, trajectory.totalSections && trajectory.scope === "modules" ? `of ${trajectory.totalSections} in the app` : scopeText, "neutral"),
    glassStat("Got better", count("better"), sectionWord(count("better")), count("better") ? "positive" : "neutral"),
    glassStat("About the same", count("same"), sectionWord(count("same")), "neutral"),
    glassStat("Got worse", count("worse"), sectionWord(count("worse")), count("worse") ? "negative" : "positive"),
  ])}${sectionCards}</section>`;

  // ---- problem tabs
  const stillOpen = trajectory.modules.flatMap((module) => module.problems.stillOpen);
  const oldCount = oldProblemsCount(trajectory);
  const logicNote = trajectory.logicCheck && trajectory.logicCheck.status !== "skipped"
    ? notice(`Only problems introduced since the last check. Each one was checked <strong>by its logic</strong> against the earlier reports of this product (any section); the ones already reported before are under <em>Old problems</em>.${trajectory.logicCheck.status !== "done" ? ` The check was ${esc(trajectory.logicCheck.status)}: ${esc(trajectory.logicCheck.note)}.` : ""}`, "ℹ")
    : "";
  const newTab = `<section id="sec-new" class="section">${secHead(`New problems · ${added.length}`)}${logicNote}${problemCards("new", added, "No new problems since the last check.")}</section>`;
  const fixedTab = `<section id="sec-fixed" class="section">${secHead(`Fixed since last check · ${fixed.length}`).replace("</h2>", `${infoTip(fixedInfo(fixed))}</h2>`)}${problemCards("fixed", fixed, "Nothing fixed since the last check.", `<span class="badge badge-up">Fixed</span>`)}</section>`;
  // Old problems: everything in this report that is not new — moved out of "new" by the logic check
  // (same problem / same area changed), still open from the previous report, and back from an older one.
  const oldTab = `<section id="sec-old" class="section">${secHead(`Old problems · ${oldCount}`)}${notice("Problems that were already reported in an earlier check of this product. They are not new in this sprint.", "≡")}${
    oldCount === 0 ? notice("No old problems.", "✓") : ""
  }${seenBefore.length ? `<h3 class="old-group">Marked new, but already in the previous report (logic check) · ${seenBefore.length}</h3>${judgedCards("seen", seenBefore, "", `<span class="badge badge-potential">Seen before</span>`)}` : ""}${
    changedRows.length ? `<h3 class="old-group">Marked new, same area reported before with different behaviour (logic check) · ${changedRows.length}</h3>${judgedCards("changed", changedRows, "", `<span class="badge badge-drift">Changed</span>`)}` : ""
  }${stillOpen.length ? `<h3 class="old-group">Still open from the previous report · ${stillOpen.length}</h3>${problemCards("open", stillOpen, "", `<span class="badge badge-potential">Still open</span>`)}` : ""}${cameBack.length ? `<h3 class="old-group">In an older report, missing from the last one, back now · ${cameBack.length}</h3>${problemCards("back", cameBack, "", `<span class="badge badge-down">Came back</span>`)}` : ""}</section>`;

  // ---- hotspots
  const mixCards = TYPE_ORDER.filter((type) => trajectory.mix[type]).map((type) => {
    const m = trajectory.mix[type];
    const d = m.now - m.before;
    return glassStat(
      `${type} problems`,
      trajectory.firstCheck ? m.now : `${m.before} → ${m.now}`,
      trajectory.firstCheck ? "open now" : d === 0 ? "no change" : `${Math.abs(d)} ${d < 0 ? "fewer" : "more"}`,
      trajectory.firstCheck ? "neutral" : lowerIsBetter(m.before, m.now),
    );
  });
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
${mixCards.length ? statBar(mixCards) : ""}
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
    { key: "old", label: "Old problems", count: String(oldCount), hot: false },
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
  @media (max-width: 900px) { .glass-row.four { grid-template-columns: 1fr 1fr; } }
  @media (max-width: 560px) { .glass-row.four, .glass-row.two { grid-template-columns: 1fr; } }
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
  .spark { width: 260px; max-width: 100%; height: auto; }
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
  .old-group { font-size: 15px; font-weight: 600; color: var(--text-tertiary); margin: 28px 0 12px; }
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
${oldTab}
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
