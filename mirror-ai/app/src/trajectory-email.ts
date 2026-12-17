/**
 * The Mirror AI trend email: a short, plain-language summary of whether the app
 * got better or worse since the last check (trajectory.json), as a subject, an
 * HTML body and a plain-text body.
 *
 *   node --experimental-strip-types src/trajectory-email.ts <trajectory.json> [--html out.html] [--text out.txt]
 */
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { APP_NAMES } from "./reports-home.ts";
import { oldProblemsCount, type ModuleTrend, type Trajectory } from "./trajectory.ts";

export interface Email {
  subject: string;
  html: string;
  text: string;
}

const COLOR = { better: "#1b7f3b", worse: "#c62828", same: "#5f6368" } as const;
const ARROW = { better: "▲", worse: "▼", same: "●" } as const;
const SECURITY_KEY = "appwidesecurity";

export function appLabel(trajectory: Trajectory): string {
  const id = trajectory.app || trajectory.market;
  return APP_NAMES[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

function day(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

function shortDay(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** A trend score as signed points: +7 points, -1 point. */
const pts = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value)} ${Math.abs(value) === 1 ? "point" : "points"}`;

function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function headline(trajectory: Trajectory, sectionsOnly: boolean): { text: string; color: string; note: string | null } {
  if (trajectory.firstCheck) return { text: "First check, nothing to compare yet", color: COLOR.same, note: null };
  if (trajectory.noCodeChange) return { text: "No code changed since last check", color: COLOR.same, note: null };
  const direction = trajectory.direction ?? "same";
  const note = sectionsOnly ? `(for ${trajectory.modules.filter(isSection).length === 1 ? "this section" : `these ${trajectory.modules.filter(isSection).length} sections`} only)` : null;
  if (direction === "same") return { text: "● About the same as last check", color: COLOR.same, note };
  return { text: `${ARROW[direction]} ${pts(trajectory.trendScore!)}  ${direction === "better" ? "BETTER" : "WORSE"} than last check`, color: COLOR[direction], note };
}

function isSection(module: ModuleTrend): boolean {
  return module.key !== "miscellaneous" && module.key !== SECURITY_KEY;
}

/** "Sprint 21" from a branch like caribbean/release/sprint-21 or feature/v2.28/sprint_2.28; null when the name has no sprint. */
export function sprintOf(branch: string | null | undefined): string | null {
  const match = /sprint[-_ ]?(\d+(?:\.\d+)?)/i.exec(branch ?? "");
  return match ? `Sprint ${match[1]}` : null;
}

/** The header line naming what was audited: "Sprint 21 (caribbean/release/sprint-21)", or both branches when they differ. */
export function branchLine(trajectory: Trajectory): string | null {
  const android = trajectory.androidBranch;
  const ios = trajectory.iosBranch;
  if (!android && !ios) return null;
  if (android && ios && android !== ios) {
    const a = sprintOf(android);
    const i = sprintOf(ios);
    const sprint = a && a === i ? `${a} · ` : "";
    return `${sprint}Android: ${android} · iPhone: ${ios}`;
  }
  const branch = (android ?? ios)!;
  const sprint = sprintOf(branch);
  return sprint ? `${sprint} (${branch})` : `Branch: ${branch}`;
}

function subjectSprint(trajectory: Trajectory): string | null {
  const a = sprintOf(trajectory.androidBranch);
  const i = sprintOf(trajectory.iosBranch);
  if (a && i && a !== i) return `${a} / ${i}`;
  return a ?? i;
}

export function subjectOf(trajectory: Trajectory): string {
  const app = `${appLabel(trajectory)} app`;
  const sections = trajectory.modules.filter(isSection);
  const parts: string[] = [];
  if (trajectory.firstCheck) parts.push(`${app} · first check`);
  else if (trajectory.noCodeChange) parts.push(`● No code change · ${app}`);
  else if (trajectory.direction === "same") parts.push(`● About the same · ${app}`);
  else parts.push(`${ARROW[trajectory.direction!]} ${pts(trajectory.trendScore!)} ${trajectory.direction} · ${app}`);
  const sprint = subjectSprint(trajectory);
  if (sprint) parts.push(sprint);
  if (trajectory.scope === "modules") parts.push(`${plural(sections.length, "section")} checked`);
  if (!trajectory.firstCheck) parts.push(plural(trajectory.newProblems, "new problem"));
  let subject = parts.join(" · ");
  if (trajectory.newSerious > 0) subject += `, ${plural(trajectory.newSerious, "serious security risk", "serious security risks")}`;
  return subject;
}

interface Row {
  label: string;
  value: string;
  note?: string;
}

function numberRows(trajectory: Trajectory): Row[] {
  const big = trajectory.bigOpen - trajectory.bigOpenBefore;
  const bigNote = trajectory.firstCheck ? undefined : big === 0 ? "(same as last time)" : `(${Math.abs(big)} ${big < 0 ? "fewer" : "more"} than last time)`;
  if (trajectory.firstCheck) {
    return [
      { label: "Health score", value: `${trajectory.healthAfter ?? "—"}`, note: "(out of 100)" },
      { label: "Big issues open", value: `${trajectory.bigOpen}` },
    ];
  }
  return [
    { label: "Health score", value: `${trajectory.healthBefore ?? "—"} → ${trajectory.healthAfter ?? "—"}`, note: "(out of 100)" },
    { label: "New problems", value: `${trajectory.newProblems}`, note: "(came with recent code changes)" },
    { label: "Problems fixed", value: `${trajectory.fixed}` },
    { label: "Old problems", value: `${oldProblemsCount(trajectory)}`, note: "(already reported before)" },
    { label: "Serious security", value: `${trajectory.newSerious}`, note: "new" },
    { label: "Big issues open", value: `${trajectory.bigOpen}`, note: bigNote },
  ];
}

function movers(trajectory: Trajectory, direction: "better" | "worse"): ModuleTrend[] {
  return trajectory.modules
    .filter((module) => isSection(module) && module.direction === direction && module.trendScore !== null)
    .sort((a, b) => Math.abs(b.trendScore!) - Math.abs(a.trendScore!))
    .slice(0, 3);
}

function sectionLine(module: ModuleTrend): { head: string; detail: string; color: string } {
  if (module.failed) return { head: `${module.label}`, detail: "Check didn't finish, try again.", color: COLOR.same };
  if (module.firstCheck) return { head: `${module.label}`, detail: "First check, nothing to compare yet.", color: COLOR.same };
  if (module.noCodeChange) return { head: `${module.label}`, detail: "No code changed since last check.", color: COLOR.same };
  const direction = module.direction ?? "same";
  const head = direction === "same" ? `${module.label}   ● about the same` : `${module.label}   ${ARROW[direction]} ${pts(module.trendScore!)} ${direction}`;
  return {
    head,
    detail: `Last checked ${shortDay(module.baselineDate)} · ${plural(module.newProblems, "new problem")} · ${module.fixed} fixed`,
    color: COLOR[direction],
  };
}

export function renderEmail(trajectory: Trajectory): Email {
  const sectionsOnly = trajectory.scope === "modules";
  const app = appLabel(trajectory);
  const sections = trajectory.modules.filter(isSection);
  const head = headline(trajectory, sectionsOnly);
  const rows = numberRows(trajectory);

  // ---- header lines
  const header: string[] = [`${app} app · checked on ${day(trajectory.date)}`];
  const branch = branchLine(trajectory);
  if (branch) header.push(branch);
  if (trajectory.workspace) header.push(`Workspace: ${trajectory.workspace}`);
  if (sectionsOnly) {
    header.push(sections.map((module) => module.label).join(", "));
  } else {
    header.push("Whole Project");
    if (trajectory.comparedWith) header.push(`Compared with the last check on ${day(trajectory.comparedWith)}`);
  }

  // ---- middle block
  const middleText: string[] = [];
  const middleHtml: string[] = [];
  if (!trajectory.firstCheck && !sectionsOnly) {
    const better = sections.filter((module) => module.direction === "better").length;
    const same = sections.filter((module) => module.direction === "same").length;
    const worse = sections.filter((module) => module.direction === "worse").length;
    const line = `App sections:  ${better} got better · ${same} same · ${worse} got worse`;
    middleText.push(line);
    middleHtml.push(
      `<td style="padding:14px 24px;font-size:14px;color:#202124;border-top:1px solid #e8eaed">App sections:&nbsp; <b style="color:${COLOR.better}">${better} got better</b> · ${same} same · <b style="color:${COLOR.worse}">${worse} got worse</b></td>`,
    );
    const worst = movers(trajectory, "worse");
    const best = movers(trajectory, "better");
    if (worst.length || best.length) {
      const fmt = (list: ModuleTrend[], arrow: string) => list.map((module) => `${module.label} ${arrow} ${pts(module.trendScore!)}`).join("  ·  ");
      const textLines: string[] = [];
      const htmlLines: string[] = [];
      if (worst.length) {
        textLines.push(`Got worse:   ${fmt(worst, "▼")}`);
        htmlLines.push(`<div style="margin:2px 0"><span style="color:#5f6368">Got worse:</span>&nbsp; <span style="color:${COLOR.worse}">${esc(fmt(worst, "▼"))}</span></div>`);
      }
      if (best.length) {
        textLines.push(`Got better:  ${fmt(best, "▲")}`);
        htmlLines.push(`<div style="margin:2px 0"><span style="color:#5f6368">Got better:</span>&nbsp; <span style="color:${COLOR.better}">${esc(fmt(best, "▲"))}</span></div>`);
      }
      middleText.push(textLines.join("\n"));
      middleHtml.push(`<td style="padding:14px 24px;font-size:14px;border-top:1px solid #e8eaed">${htmlLines.join("")}</td>`);
    }
  }
  if (sectionsOnly && sections.length > 1) {
    const lines = sections.map(sectionLine);
    middleText.push(["SECTION BY SECTION", "", lines.map((line) => `${line.head}\n${line.detail}`).join("\n\n")].join("\n"));
    middleHtml.push(
      `<td style="padding:14px 24px;border-top:1px solid #e8eaed"><div style="font-size:12px;letter-spacing:.06em;color:#5f6368;margin-bottom:8px">SECTION BY SECTION</div>${lines
        .map((line) => `<div style="margin:0 0 10px"><div style="font-size:15px;font-weight:600;color:${line.color}">${esc(line.head)}</div><div style="font-size:13px;color:#5f6368">${esc(line.detail)}</div></div>`)
        .join("")}</td>`,
    );
  } else if (sectionsOnly && sections.length === 1) {
    const only = sections[0];
    if (only.failed || only.firstCheck || only.noCodeChange) {
      const line = sectionLine(only);
      middleText.push(`${line.head}: ${line.detail}`);
      middleHtml.push(`<td style="padding:14px 24px;font-size:14px;color:#5f6368;border-top:1px solid #e8eaed">${esc(`${line.head}: ${line.detail}`)}</td>`);
    }
  }
  if (sectionsOnly && trajectory.wholeApp) {
    const whole = trajectory.wholeApp;
    const change = whole.direction === "same" ? "● about the same" : `${ARROW[whole.direction]} ${pts(whole.trendScore)}`;
    const line = `Whole app right now: ${change} since ${shortDay(whole.since)} full check`;
    const note = `(${plural(whole.notRechecked, "section")} not rechecked today)`;
    middleText.push(`${line}\n${note}`);
    middleHtml.push(
      `<td style="padding:14px 24px;font-size:14px;border-top:1px solid #e8eaed"><div>Whole app right now: <b style="color:${COLOR[whole.direction]}">${esc(change)}</b> since ${esc(shortDay(whole.since))} full check</div><div style="font-size:13px;color:#5f6368">${esc(note)}</div></td>`,
    );
  }

  // ---- links
  const links: { label: string; href: string }[] = [];
  if (trajectory.reportUrl) links.push({ label: "See full report", href: trajectory.reportUrl });
  if (trajectory.trendUrl) links.push({ label: "See trend report", href: trajectory.trendUrl });
  if (trajectory.jiraKey) links.push({ label: `Jira: ${trajectory.jiraKey}`, href: trajectory.jiraUrl ?? "" });

  // ---- plain text
  const width = Math.max(...rows.map((row) => row.label.length)) + 3;
  const text = [
    "MIRROR AI · Android vs iPhone app check",
    ...header,
    "",
    `      ${head.text}`,
    ...(head.note ? [`      ${head.note}`] : []),
    "",
    ...rows.map((row) => `${row.label.padEnd(width)}${row.value.padStart(7)}${row.note ? `   ${row.note}` : ""}`),
    ...middleText.flatMap((block) => ["", block]),
    "",
    ...links.map((link) => `${link.label}: ${link.href}`),
    "",
  ].join("\n");

  // ---- HTML (table layout + inline styles: what mail clients render reliably)
  const rowHtml = rows
    .map(
      (row) =>
        `<tr><td style="padding:3px 0;font-size:14px;color:#202124;white-space:nowrap">${esc(row.label)}</td><td style="padding:3px 12px;font-size:15px;font-weight:600;color:#202124;text-align:right;white-space:nowrap">${esc(row.value)}</td><td style="padding:3px 0;font-size:13px;color:#5f6368">${esc(row.note ?? "")}</td></tr>`,
    )
    .join("");
  const button = (link: { label: string; href: string }, primary: boolean) =>
    link.href
      ? `<a href="${esc(link.href)}" style="display:inline-block;margin:0 6px;padding:10px 18px;border-radius:6px;font-size:14px;font-weight:600;text-decoration:none;${primary ? "background:#1a73e8;color:#ffffff" : "background:#ffffff;color:#1a73e8;border:1px solid #dadce0"}">${esc(link.label)}</a>`
      : `<span style="display:inline-block;margin:0 6px;padding:10px 18px;font-size:14px;color:#5f6368">${esc(link.label)}</span>`;
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subjectOf(trajectory))}</title></head>
<body style="margin:0;padding:0;background:#f1f3f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f3f4;padding:24px 8px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border-radius:10px;border:1px solid #e0e0e0">
<tr><td style="padding:20px 24px 14px">
<div style="font-size:12px;letter-spacing:.08em;color:#5f6368;font-weight:600">MIRROR AI · ANDROID VS IPHONE APP CHECK</div>
${header.map((line, i) => `<div style="font-size:${i === 0 ? 16 : 13}px;color:${i === 0 ? "#202124" : "#5f6368"};${i === 0 ? "font-weight:600;margin-top:6px" : "margin-top:2px"}">${esc(line)}</div>`).join("\n")}
</td></tr>
<tr><td align="center" style="padding:22px 24px;border-top:1px solid #e8eaed">
<div style="font-size:26px;font-weight:700;color:${head.color}">${esc(head.text)}</div>
${head.note ? `<div style="font-size:13px;color:#5f6368;margin-top:4px">${esc(head.note)}</div>` : ""}
</td></tr>
<tr><td style="padding:14px 24px;border-top:1px solid #e8eaed"><table role="presentation" cellspacing="0" cellpadding="0">${rowHtml}</table></td></tr>
${middleHtml.map((cell) => `<tr>${cell}</tr>`).join("\n")}
${links.length ? `<tr><td align="center" style="padding:18px 24px 22px;border-top:1px solid #e8eaed">${links.map((link, i) => button(link, i === 0)).join("")}</td></tr>` : ""}
</table>
</td></tr></table>
</body></html>
`;
  return { subject: subjectOf(trajectory), html, text };
}

export function main(argv: string[]): number {
  const file = argv[0];
  if (!file) {
    console.error("usage: trajectory-email.ts <trajectory.json> [--html out.html] [--text out.txt]");
    return 2;
  }
  const email = renderEmail(JSON.parse(readFileSync(file, "utf8")) as Trajectory);
  const arg = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const html = arg("--html");
  const text = arg("--text");
  if (html) writeFileSync(html, email.html);
  if (text) writeFileSync(text, email.text);
  console.log(`Subject: ${email.subject}\n\n${email.text}`);
  return 0;
}

// realpath: /tmp and other symlinked paths still count as running this file directly.
const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (import.meta.url === entry) process.exitCode = main(process.argv.slice(2));
