/**
 * A problem that is still there must read the same as last time. Each run words,
 * titles and numbers its findings afresh, so a problem the trend knows is old
 * (still open, came back, or found by the logic check in an earlier report) can
 * show up with a new heading and description and look like a new finding.
 *
 * This copies the earlier report's row into the current report for those rows:
 * heading, description, severity, confidence, platform and every other cell come
 * from the earlier row, so a problem that was Medium stays Medium in every later
 * report. Only the row ID stays as numbered now, and cited line numbers are
 * refreshed to where the code is now. A module's security Counts table is
 * corrected for any severity or platform carried over.
 *
 * MIRROR_AI_KEEP_EARLIER_SEVERITY=off brings back the older behaviour: only the
 * heading and description are copied, and severity, confidence, platform and
 * contract state stay as found now.
 *
 *   node src/same-wording.ts --current <run dir> --history <reports/<app> dir> --trajectory <trajectory.json>
 *
 * Rewrites parity-report.md, rebuilds summary.json and the report UI (parity-report.html,
 * .ui.md and .pdf when Chrome is there, as the audit renders them), and
 * updates the areas of those rows in trajectory.json so the trend report uses
 * the same headings.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { main as renderReportUi } from "./report-ui.ts";
import { summarizeReport, type ReportSummary } from "./report-summary.ts";
import { claudeJudge, shortlist, type JudgeFn, type JudgeItem } from "./logic-judge.ts";
import { earlierRefOf, itemsOf, type EarlierRef, type ProblemRow, type Trajectory } from "./trajectory.ts";

/** Columns that describe what is found now (in the older, wording-only mode). */
const CURRENT_FACTS = /^(id|severity|confidence|platform|matched|divergent|contract|drift|join key)$/i;
/** An old problem keeps the earlier row whole (severity and confidence included) unless this is off. */
export const keepEarlierSeverity = () => !/^(off|0|false|no)$/i.test(process.env.MIRROR_AI_KEEP_EARLIER_SEVERITY ?? "");
/** Columns never copied from the earlier row. */
const keepsCurrent = (column: string, wholeRow: boolean) => (wholeRow ? /^id$/i : CURRENT_FACTS).test(column.replace(/\*/g, "").trim());

const FILE_REF = /([A-Za-z0-9_./+-]+\.(?:kt|kts|swift|java|xml|plist|gradle|json|m|h)):(\d+(?:-\d+)?)/g;

interface TableRow {
  section: string;
  id: string;
  header: string[];
  cells: string[];
  line: number;
}

/** Cells of a Markdown table row; escaped pipes (\|) stay inside their cell. */
export function cellsOf(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

const idOf = (cell: string) => cell.replace(/\*/g, "").trim();
const isDivider = (line: string | undefined) => !!line && /^\|\s*:?-{3,}/.test(line.trim());

/** Every table row of a parity report with its section, table header and row ID. */
export function tableRows(markdown: string): TableRow[] {
  const lines = markdown.split("\n");
  const rows: TableRow[] = [];
  let section = "";
  let header: string[] | null = null;
  lines.forEach((line, index) => {
    const heading = /^# Business logic audit — (.+)$/.exec(line);
    if (heading) {
      section = heading[1].trim();
      header = null;
      return;
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      header = null;
      return;
    }
    if (isDivider(lines[index + 1])) {
      header = cellsOf(trimmed);
      return;
    }
    if (isDivider(trimmed) || !header || !section) return;
    const cells = cellsOf(trimmed);
    if (cells.length !== header.length) return;
    rows.push({ section, id: idOf(cells[0]), header, cells, line: index });
  });
  return rows;
}

/** Earlier cell text with its `file:line` citations moved to the lines the current row cites for the same file. */
export function refreshLines(earlierCell: string, currentRow: string[]): string {
  const now = new Map<string, string>();
  const byName = new Map<string, string[]>();
  for (const cell of currentRow)
    for (const match of cell.matchAll(FILE_REF)) {
      if (!now.has(match[1])) now.set(match[1], match[2]);
      const name = path.basename(match[1]);
      byName.set(name, [...(byName.get(name) ?? []), match[2]]);
    }
  return earlierCell.replace(FILE_REF, (whole, file: string, lines: string) => {
    const exact = now.get(file);
    if (exact) return `${file}:${exact}`;
    const sameName = byName.get(path.basename(file));
    return sameName && sameName.length === 1 ? `${file}:${sameName[0]}` : `${file}:${lines}`;
  });
}

export interface WordingLink {
  section: string;
  id: string;
  earlier: EarlierRef;
  /** Already confirmed the same problem by the logic check (seen before). */
  verified?: boolean;
}

const words = (text: string) => new Set(text.toLowerCase().replace(/`[^`]*`/g, " ").match(/[a-z]{3,}/g) ?? []);
function jaccard(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared++;
  return shared / (x.size + y.size - shared);
}
/** The row's title column (Business Area, Screen, …): the first column that is neither ID nor kept current. */
const titleIndex = (header: string[]) => header.findIndex((column, index) => index > 0 && !CURRENT_FACTS.test(column.replace(/\*/g, "").trim()) && !/^(rule|domain|masvs)$/i.test(column.trim()));
/** Clearly the same finding without asking: the same API endpoint, or titles that mostly agree. */
function obviouslySame(target: TableRow, source: TableRow): boolean {
  if (target.cells[0].startsWith("`")) return target.cells[0] === source.cells[0];
  const title = titleIndex(target.header);
  return title > 0 && /^(business area|screen)$/i.test(target.header[title].trim()) && jaccard(target.cells[title], source.cells[title]) >= 0.6;
}

/**
 * Rewrites the linked rows of the current report with the earlier wording. Rows
 * are only rewritten when both tables have the same columns.
 */
export async function keepEarlierWording(
  current: string,
  earlier: (ref: EarlierRef) => string | null,
  links: WordingLink[],
  judge: JudgeFn | null = claudeJudge({ batchSize: 6 }),
  wholeRow = keepEarlierSeverity(),
): Promise<{ markdown: string; kept: WordingLink[]; unconfirmed: number; regraded: number }> {
  const lines = current.split("\n");
  const nowRows = tableRows(current);
  const parsed = new Map<string, TableRow[]>();
  const kept: WordingLink[] = [];
  const done = new Set<number>();
  const planned: { link: WordingLink; target: TableRow; source: TableRow; pool: TableRow[] }[] = [];
  for (const link of links) {
    const target = nowRows.find((row) => row.section === link.section && row.id === link.id && !done.has(row.line));
    if (!target) continue;
    const key = `${link.earlier.folder}|${link.earlier.session ?? ""}`;
    if (!parsed.has(key)) {
      const markdown = earlier(link.earlier);
      parsed.set(key, markdown ? tableRows(markdown) : []);
    }
    const source = parsed.get(key)!.find((row) => row.section === link.earlier.section && row.id === link.earlier.id && row.header.join("|") === target.header.join("|"));
    if (!source || done.has(target.line)) continue;
    done.add(target.line);
    planned.push({ link, target, source, pool: parsed.get(key)! });
  }
  // Loose matches (a shared file and a few words) can pair the wrong rows. For those the logic
  // check reads the current row against the likeliest earlier rows (shared files and code names,
  // the trend's pick included) and names the one with the same logic; only that row's wording is
  // used. No confirmation, no rewording: earlier text must never land on a different finding.
  const rowText = (row: TableRow) => `| ${row.cells.join(" | ")} |`;
  const refOf = (folder: string, row: TableRow) => `${folder} · ${row.section} ${row.id}`;
  const loose = planned.filter(({ link, target, source }) => !link.verified && !obviouslySame(target, source));
  const ask: JudgeItem[] = loose.map(({ link, target, source, pool }) => {
    const sameTable = pool.filter((row) => row.header.join("|") === target.header.join("|"));
    const picks = shortlist({ section: target.section, id: target.id, text: lines[target.line] }, sameTable.map((row) => ({ section: row.section, id: row.id, text: rowText(row), report: link.earlier.folder })), 6);
    const paired = { ref: refOf(link.earlier.folder, source), text: rowText(source).slice(0, 900) };
    const candidates = [paired, ...picks.filter((pick) => pick.ref !== paired.ref)].slice(0, 6);
    return { key: `${link.section} ${link.id}`, severity: "", type: "", now: lines[target.line].slice(0, 1400), candidates };
  });
  const chosen = new Map<string, EarlierRef>();
  if (ask.length && judge) {
    try {
      for (const answer of (await judge(ask)).values()) {
        const ref = answer.verdict === "existed" ? earlierRefOf(answer.previous) : undefined;
        const offered = ask.find((item) => item.key === answer.key)?.candidates.some((candidate) => candidate.ref === answer.previous);
        if (ref && offered) chosen.set(answer.key, ref);
      }
    } catch {
      /* no logic check: loose matches keep their current wording */
    }
  }
  const asked = new Set(ask.map((item) => item.key));
  let unconfirmed = 0;
  let regraded = 0;
  const securityMoves: SecurityMove[] = [];
  for (const entry of planned) {
    const { link, target } = entry;
    let { source } = entry;
    const key = `${link.section} ${link.id}`;
    if (asked.has(key)) {
      const ref = chosen.get(key);
      const picked = ref && entry.pool.find((row) => row.section === ref.section && row.id === ref.id && row.header.join("|") === target.header.join("|"));
      if (!picked) {
        unconfirmed++;
        continue;
      }
      source = picked;
    }
    const cells = target.header.map((column, index) =>
      index === 0 || keepsCurrent(column, wholeRow) ? target.cells[index] : refreshLines(source.cells[index], target.cells),
    );
    if (cells.every((cell, index) => cell === target.cells[index])) continue;
    const at = (name: RegExp) => target.header.findIndex((column) => name.test(column.replace(/\*/g, "").trim()));
    const severityAt = at(/^severity$/i);
    const confidenceAt = at(/^confidence$/i);
    if ((severityAt >= 0 && cells[severityAt] !== target.cells[severityAt]) || (confidenceAt >= 0 && cells[confidenceAt] !== target.cells[confidenceAt])) regraded++;
    const platformAt = at(/^platform$/i);
    if (/^SEC-\d+/.test(target.id) && severityAt >= 0)
      securityMoves.push({
        section: target.section,
        from: { severity: target.cells[severityAt], platform: platformAt >= 0 ? target.cells[platformAt] : "" },
        to: { severity: cells[severityAt], platform: platformAt >= 0 ? cells[platformAt] : "" },
      });
    lines[target.line] = `| ${cells.join(" | ")} |`;
    kept.push(link);
  }
  return { markdown: adjustSecurityCounts(lines.join("\n"), securityMoves), kept, unconfirmed, regraded };
}

interface SecurityMove {
  section: string;
  from: { severity: string; platform: string };
  to: { severity: string; platform: string };
}

const SEVERITY_COLUMNS = ["critical", "high", "medium", "low", "info"];
const platformsOf = (platform: string) => {
  const text = platform.replace(/\*/g, "").toLowerCase();
  const both = /both|all|cross|app-?wide/.test(text);
  return [...(both || /android/.test(text) ? ["android"] : []), ...(both || /ios/.test(text) ? ["ios"] : [])];
};

/**
 * Rebuilds the "#### Counts" table of every module whose security rows were carried over, from
 * that module's security findings rows (a row for Both counts on Android and on iOS), so the table
 * agrees with the findings below it. Modules with no carried-over change are left exactly as written.
 */
export function adjustSecurityCounts(markdown: string, moves: SecurityMove[]): string {
  const sections = new Set(moves.filter((move) => move.from.severity !== move.to.severity || move.from.platform !== move.to.platform).map((move) => move.section));
  if (!sections.size) return markdown;
  const lines = markdown.split("\n");
  const tally = new Map<string, Map<string, number>>();
  const countRows: { section: string; index: number }[] = [];
  let section = "";
  let sub = "";
  let header: string[] | null = null;
  lines.forEach((line, index) => {
    const heading = /^# Business logic audit — (.+)$/.exec(line);
    if (heading) {
      section = heading[1].trim();
      sub = "";
      header = null;
      return;
    }
    const subHeading = /^#{2,4}\s+(.*)$/.exec(line);
    if (subHeading) {
      sub = /^counts\b/i.test(subHeading[1].trim()) && line.startsWith("####") ? "counts" : /security findings/i.test(subHeading[1]) ? "findings" : "";
      header = null;
      return;
    }
    if (!sections.has(section) || !sub || !line.trim().startsWith("|") || isDivider(line)) return;
    const cells = cellsOf(line);
    const first = cells[0].replace(/\*/g, "").trim();
    if (!header) {
      header = cells.map((cell) => cell.replace(/\*/g, "").trim().toLowerCase());
      return;
    }
    if (sub === "counts" && /^(android|ios)$/i.test(first)) countRows.push({ section, index });
    if (sub === "findings" && /^SEC-\d+/.test(first)) {
      const severity = (cells[cells.length - 2] ?? "").replace(/\*/g, "").trim().toLowerCase();
      const platformAt = header.indexOf("platform");
      for (const platform of platformsOf(platformAt >= 0 ? cells[platformAt] : "both")) {
        const counts = tally.get(section) ?? new Map<string, number>();
        counts.set(`${platform}|${severity}`, (counts.get(`${platform}|${severity}`) ?? 0) + 1);
        tally.set(section, counts);
      }
    }
  });
  for (const { section: name, index } of countRows) {
    const cells = cellsOf(lines[index]);
    const platform = cells[0].replace(/\*/g, "").trim().toLowerCase();
    const head = countsHeader(lines, index);
    if (!head) continue;
    head.forEach((column, at) => {
      if (SEVERITY_COLUMNS.includes(column)) cells[at] = String(tally.get(name)?.get(`${platform}|${column}`) ?? 0);
    });
    lines[index] = `| ${cells.join(" | ")} |`;
  }
  return lines.join("\n");
}

/** The header of the table a Counts row belongs to (the nearest row above that starts with Platform). */
function countsHeader(lines: string[], index: number): string[] | null {
  for (let at = index - 1; at >= 0 && lines[at].trim().startsWith("|"); at--) {
    const cells = cellsOf(lines[at]).map((cell) => cell.replace(/\*/g, "").trim().toLowerCase());
    if (cells[0] === "platform") return cells;
  }
  return null;
}

/** Old rows of the trend: still open, came back, and seen before by the logic check. */
export function wordingLinks(trajectory: Trajectory): WordingLink[] {
  const links: WordingLink[] = [];
  for (const module of trajectory.modules) {
    for (const row of [...module.problems.stillOpen, ...module.problems.cameBack]) if (row.earlier) links.push({ section: row.section, id: row.id, earlier: row.earlier });
    for (const row of module.problems.seenBefore ?? []) if (row.earlier) links.push({ section: row.section, id: row.id, earlier: row.earlier, verified: true });
  }
  return links;
}

/** The parity-report.md of an earlier run in reports/<app>: same session first, then the folder name. */
export function earlierReader(historyDir: string): (ref: EarlierRef) => string | null {
  const runs = existsSync(historyDir)
    ? readdirSync(historyDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
          const dir = path.join(historyDir, entry.name);
          let meta: { folder?: string; sessionId?: string } = {};
          try {
            meta = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
          } catch {
            /* no run.json */
          }
          return { dir, name: entry.name, folder: meta.folder ?? entry.name, session: meta.sessionId };
        })
        .filter((run) => existsSync(path.join(run.dir, "parity-report.md")))
    : [];
  return (ref) => {
    const run =
      (ref.session && runs.find((candidate) => candidate.session === ref.session)) ||
      runs.find((candidate) => candidate.name === ref.folder) ||
      runs.find((candidate) => candidate.folder === ref.folder);
    return run ? readFileSync(path.join(run.dir, "parity-report.md"), "utf8") : null;
  };
}

/** After the rewrite, the trend rows take the areas of the rebuilt summary, so both reports use the same headings. */
export function syncAreas(trajectory: Trajectory, summary: ReportSummary): void {
  const areas = new Map<string, string>();
  for (const module of summary.modules) for (const item of itemsOf(module)) areas.set(`${module.label}|${item.id}`, item.area);
  for (const module of trajectory.modules)
    for (const list of [module.problems.stillOpen, module.problems.cameBack, module.problems.seenBefore ?? []] as ProblemRow[][])
      for (const row of list) {
        const area = areas.get(`${row.section}|${row.id}`);
        if (row.earlier && area) row.area = area;
      }
  for (const row of trajectory.longestOpen ?? []) {
    const area = areas.get(`${row.section}|${row.id}`);
    if (row.earlier && area) row.area = area;
  }
}

export async function main(argv: string[]): Promise<number> {
  const arg = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const currentDir = arg("--current");
  const historyDir = arg("--history");
  const trajectoryFile = arg("--trajectory");
  if (!currentDir || !historyDir || !trajectoryFile) {
    console.error("usage: same-wording.ts --current <run dir> --history <reports/<app> dir> --trajectory <trajectory.json>");
    return 2;
  }
  const mdFile = path.join(currentDir, "parity-report.md");
  if (!existsSync(mdFile) || !existsSync(trajectoryFile)) {
    console.error("same-wording: parity-report.md or trajectory.json missing; nothing changed");
    return 0;
  }
  const trajectory = JSON.parse(readFileSync(trajectoryFile, "utf8")) as Trajectory;
  const useJudge = !/^(off|0|false|no)$/i.test(process.env.MIRROR_AI_TREND_LOGIC ?? "");
  const { markdown, kept, unconfirmed, regraded } = await keepEarlierWording(readFileSync(mdFile, "utf8"), earlierReader(historyDir), wordingLinks(trajectory), useJudge ? claudeJudge({ batchSize: 6 }) : null);
  if (unconfirmed) console.error(`same-wording: ${unconfirmed} loose match(es) not confirmed by the logic check keep their current wording`);
  if (kept.length === 0) {
    console.error("same-wording: no old problem needed its earlier wording");
    return 0;
  }
  writeFileSync(mdFile, markdown);
  const summary = summarizeReport(markdown);
  writeFileSync(path.join(currentDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const pdf = path.join(currentDir, "parity-report.pdf");
  await renderReportUi([currentDir, "--out", path.join(currentDir, "parity-report.html"), "--md", path.join(currentDir, "parity-report.ui.md"), ...(existsSync(pdf) ? ["--pdf", pdf] : [])]);
  syncAreas(trajectory, summary);
  writeFileSync(trajectoryFile, `${JSON.stringify(trajectory, null, 2)}\n`);
  console.error(`same-wording: ${kept.length} old problem(s) now read as in the earlier report (${regraded} kept the earlier severity or confidence); report and summary.json rebuilt.`);
  return 0;
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === entry) process.exitCode = await main(process.argv.slice(2));
