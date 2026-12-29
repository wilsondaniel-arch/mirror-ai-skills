/**
 * Adds a second pass to a finished report: the findings of modules both have go
 * into the first report's own tables (numbered after the ones already there), and
 * modules only the second pass has are added at the end. Nothing already in the
 * report is removed or reworded.
 *
 *   node src/append-report.ts <run-dir> <second-pass.md> <coverage.json>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { rerender, splitModules } from "./merge-report.ts";
import { withCoverage, type NewCodeCoverage } from "./new-code-coverage.ts";
import { scrubCommits } from "./no-commit.ts";
import { moduleKeyOf } from "./report-summary.ts";

interface Part {
  /** "### 4. Security Analysis" and "#### Security findings", without the marks and number. */
  section: string;
  sub: string;
  lines: string[];
}

const ID = /\b(BL|SEC|UI|SECRET)-(\d+)/g;
/** Facts about the run or the checkout, not findings: the first pass's stay as they are. */
const KEEP_FIRST = /^(meta|counts|baseline headers)$/;
const nameOf = (heading: string) => heading.replace(/^#+\s*/, "").replace(/^\d+\.\s*/, "").trim().toLowerCase();

function partsOf(markdown: string): Part[] {
  const parts: Part[] = [{ section: "", sub: "", lines: [] }];
  for (const line of markdown.split("\n")) {
    const heading = /^(#{3,4})\s+/.exec(line);
    if (heading) parts.push(heading[1].length === 3 ? { section: nameOf(line), sub: "", lines: [line] } : { section: parts.at(-1)!.section, sub: nameOf(line), lines: [line] });
    else parts.at(-1)!.lines.push(line);
  }
  return parts;
}

const isRow = (line: string | undefined) => !!line && line.trim().startsWith("|");
const isRule = (line: string | undefined) => !!line && /^\|\s*:?-{2,}/.test(line.trim());
const headerKey = (line: string) => line.toLowerCase().replace(/[^a-z0-9|]/g, "");

interface TableAt {
  title: string;
  header: string;
  rule: string;
  rows: string[];
  /** Index just past the last row. */
  end: number;
}

function tablesIn(lines: string[]): TableAt[] {
  const out: TableAt[] = [];
  for (let at = 0; at < lines.length; at++) {
    if (!isRow(lines[at]) || !isRule(lines[at + 1])) continue;
    let end = at + 2;
    while (isRow(lines[end])) end++;
    const before = lines.slice(0, at).filter((line) => line.trim()).at(-1) ?? "";
    out.push({ title: /^\*\*.*\*\*/.test(before.trim()) ? before : "", header: lines[at], rule: lines[at + 1], rows: lines.slice(at + 2, end), end });
    at = end - 1;
  }
  return out;
}

export function mergeModule(base: string, extra: string): { markdown: string; added: number } {
  const highest = new Map<string, number>();
  for (const match of base.matchAll(ID)) highest.set(match[1], Math.max(highest.get(match[1]) ?? 0, Number(match[2])));
  const renumbered = extra.replace(ID, (_, prefix: string, number: string) => `${prefix}-${String(Number(number) + (highest.get(prefix) ?? 0)).padStart(2, "0")}`);
  const parts = partsOf(base);
  let added = 0;
  for (const part of partsOf(renumbered)) {
    if (!part.section || KEEP_FIRST.test(part.sub)) continue;
    for (const table of tablesIn(part.lines)) {
      if (table.rows.length === 0 || /^\|\s*\**platform/i.test(table.header)) continue;
      let target = parts.find((item) => item.section === part.section && item.sub === part.sub);
      if (!target) {
        const last = parts.map((item) => item.section).lastIndexOf(part.section);
        target = { section: part.section, sub: part.sub, lines: [part.lines[0], ""] };
        parts.splice(last >= 0 ? last + 1 : parts.length, 0, target);
      }
      const same = table.title ? undefined : tablesIn(target.lines).find((item) => headerKey(item.header) === headerKey(table.header));
      if (same) target.lines.splice(same.end, 0, ...table.rows);
      else {
        // "None." no longer holds once the second pass adds a row.
        const kept = target.lines.filter((line) => !/^\*?none\b.*$/i.test(line.trim()));
        const quote = kept.findIndex((line) => line.startsWith("> "));
        const block = ["", ...(table.title ? [table.title, ""] : []), table.header, table.rule, ...table.rows, ""];
        kept.splice(quote >= 0 ? quote : kept.length, 0, ...block);
        target.lines = kept;
      }
      added += table.rows.length;
    }
  }
  const footer = renumbered.split("\n").find((line) => line.startsWith("> **Budget audit coverage**"));
  const first = parts.find((part) => part.section !== "");
  if (footer && first) {
    first.lines = [...first.lines.join("\n").trimEnd().split("\n"), "", footer.replace("**Budget audit coverage**", "**Second pass, only the code the first pass had not read**"), ""];
  }
  recount(parts);
  return { markdown: parts.map((part) => part.lines.join("\n")).join("\n").replace(/\n{3,}/g, "\n\n").trimEnd(), added };
}

/** The security Counts table again from the findings, now that rows were added. */
function recount(parts: Part[]): void {
  const counts = parts.find((part) => part.sub === "counts" && part.section.includes("security"));
  const findings = parts.find((part) => part.sub === "security findings");
  const table = counts && tablesIn(counts.lines)[0];
  const source = findings && tablesIn(findings.lines)[0];
  if (!counts || !table || !source) return;
  const cells = (line: string) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.replace(/\*/g, "").trim().toLowerCase());
  const platformAt = cells(source.header).indexOf("platform");
  if (platformAt < 0) return;
  const levels = cells(table.header).slice(1);
  const start = table.end - table.rows.length;
  table.rows.forEach((row, index) => {
    const name = cells(row)[0];
    if (name !== "android" && name !== "ios") return;
    const mine = source.rows.map(cells).filter((row) => row[platformAt] === name || /both/.test(row[platformAt] ?? ""));
    counts.lines[start + index] = `| ${name === "ios" ? "iOS" : "Android"} | ${levels.map((level) => mine.filter((row) => row.at(-2) === level).length).join(" | ")} |`;
  });
}

export function appendPass(base: string, extra: string): { markdown: string; added: Record<string, number> } {
  const first = splitModules(base);
  const added: Record<string, number> = {};
  const modules = [...first.modules];
  for (const block of splitModules(extra).modules) {
    const at = modules.findIndex((item) => moduleKeyOf(item.label) === moduleKeyOf(block.label));
    if (at < 0) {
      modules.push(block);
      added[block.label] = block.markdown.split("\n").filter((line) => /^\|\s*\**(BL|SEC)-\d+/.test(line)).length;
      continue;
    }
    const merged = mergeModule(modules[at].markdown, block.markdown);
    modules[at] = { label: modules[at].label, markdown: merged.markdown };
    added[block.label] = merged.added;
  }
  const body = modules.map((block) => block.markdown).join("\n\n---\n\n");
  return { markdown: `${first.preamble ? `${first.preamble}\n\n` : ""}${body}\n`, added };
}

export async function main(argv: string[]): Promise<number> {
  const [dir, extraFile, coverageFile] = argv;
  const mdFile = path.join(dir ?? "", "parity-report.md");
  if (!dir || !extraFile || !coverageFile || ![mdFile, extraFile, coverageFile].every((file) => existsSync(file))) {
    console.error("Usage: node src/append-report.ts <run-dir> <second-pass.md> <coverage.json>");
    return 1;
  }
  const extra = readFileSync(extraFile, "utf8");
  if (/\*\*This section could not be produced\.\*\*/.test(extra)) {
    console.error("The second pass did not finish every section; the report is left as it was. Run it again: finished parts are kept.");
    return 1;
  }
  const merged = appendPass(readFileSync(mdFile, "utf8"), extra);
  const markdown = scrubCommits(withCoverage(merged.markdown, JSON.parse(readFileSync(coverageFile, "utf8")) as NewCodeCoverage));
  writeFileSync(mdFile, markdown);
  const note = await rerender(dir, markdown);
  console.error(`Second pass added to the report: ${Object.entries(merged.added).map(([label, rows]) => `${label} ${rows}`).join(", ") || "no new section"} row(s); ${note}.`);
  return 0;
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === entry) process.exit(await main(process.argv.slice(2)));
