/**
 * New-code audit: proof of what was read. Every new line of the git diff is matched
 * with the text actually sent to the scan model, so the report states how much was
 * read, what was left out on purpose, and names whatever was not read.
 */
import { compactSource, budgetModelLabel } from "./budget-audit.ts";
import type { DiffScope, Ranges } from "./diff-scope.ts";
import { isTestPath } from "./misc-scope.ts";
import { readSources } from "./scan.ts";
import { readConfigSource } from "./security-scope.ts";

export type LineSets = Map<string, Set<number>>;
export interface ShownLines {
  android: LineSets;
  ios: LineSets;
}
type Platform = "android" | "ios";

export interface PlatformCoverage {
  files: number;
  newLines: number;
  sent: number;
  /** Blank, import, package and comment lines. */
  skipped: number;
  /** New lines in files the audit does not read (tests, resources, project files). */
  outside: number;
  unread: number;
  removedLines: number;
  removedSent: number;
}

export interface NewCodeCoverage {
  version: 1;
  complete: boolean;
  /** 2 when a second pass audited what the first one had not read. */
  passes: number;
  /** New lines the second pass audited. */
  secondPassLines?: number;
  /** Models and prompt versions of the pass that measured this. */
  auditedWith?: string;
  android: PlatformCoverage;
  ios: PlatformCoverage;
  notScanned: { platform: string; file: string; lines: number; reason: string }[];
  unread: { platform: string; file: string; lines: string }[];
}

export const emptyShown = (): ShownLines => ({ android: new Map(), ios: new Map() });

export function addShown(into: ShownLines, from: ShownLines): ShownLines {
  for (const platform of ["android", "ios"] as const) {
    for (const [file, lines] of from[platform]) {
      const known = into[platform].get(file) ?? new Set<number>();
      for (const line of lines) known.add(line);
      into[platform].set(file, known);
    }
  }
  return into;
}

export function toRanges(lines: Iterable<number>): Ranges {
  const out: Ranges = [];
  for (const line of [...lines].sort((left, right) => left - right)) {
    const last = out.at(-1);
    if (last && line <= last[1] + 1) last[1] = Math.max(last[1], line);
    else out.push([line, line]);
  }
  return out;
}

const count = (ranges: Ranges) => ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);
const nameOf = (platform: Platform) => (platform === "android" ? "Android" : "iOS");

/** Per changed file: which new lines carry code, or why the audit does not read the file. */
function classify(root: string, files: Map<string, Ranges>, shown: LineSets) {
  const sources = new Map(readSources(root).map((source) => [source.relativePath, source]));
  return [...files].map(([file, ranges]) => {
    const source = sources.get(file) ?? (shown.has(file) ? readConfigSource(root, file) : null);
    const total = count(ranges);
    if (isTestPath(file)) return { file, total, reason: "test code" };
    if (!source) return { file, total, reason: "not Kotlin, Java or Swift code" };
    const code = new Set(compactSource(source.text).body.split("\n").map((line) => Number(/^(\d+)\|/.exec(line)?.[1] ?? 0)));
    const seen = shown.get(file) ?? new Set<number>();
    const unread: number[] = [];
    let sent = 0;
    let skipped = 0;
    for (const [from, to] of ranges) {
      for (let line = from; line <= to; line++) {
        if (seen.has(line)) sent++;
        else if (!code.has(line)) skipped++;
        else unread.push(line);
      }
    }
    return { file, total, sent, skipped, unread };
  });
}

/** New lines of code no request held, per platform: what a second pass has to audit. */
export function unreadNewCode(androidPath: string, iosPath: string, scope: DiffScope, shown: ShownLines): { android: Map<string, Ranges>; ios: Map<string, Ranges> } {
  const side = (root: string, platform: Platform) =>
    new Map(
      classify(root, scope[platform].files, shown[platform]).flatMap((entry) =>
        entry.unread?.length ? [[entry.file, toRanges(entry.unread)] as [string, Ranges]] : [],
      ),
    );
  return { android: side(androidPath, "android"), ios: side(iosPath, "ios") };
}

export function measureCoverage(input: {
  androidPath: string;
  iosPath: string;
  scope: DiffScope;
  shown: ShownLines;
  removed: { android: { total: number; sent: number }; ios: { total: number; sent: number } };
  passes?: number;
  secondPassLines?: number;
}): NewCodeCoverage {
  const notScanned: NewCodeCoverage["notScanned"] = [];
  const unread: NewCodeCoverage["unread"] = [];
  const side = (root: string, platform: Platform): PlatformCoverage => {
    const totals = { files: 0, newLines: 0, sent: 0, skipped: 0, outside: 0, unread: 0, removedLines: input.removed[platform].total, removedSent: input.removed[platform].sent };
    for (const entry of classify(root, input.scope[platform].files, input.shown[platform])) {
      totals.files++;
      totals.newLines += entry.total;
      if (entry.reason) {
        totals.outside += entry.total;
        notScanned.push({ platform: nameOf(platform), file: entry.file, lines: entry.total, reason: entry.reason });
        continue;
      }
      totals.sent += entry.sent ?? 0;
      totals.skipped += entry.skipped ?? 0;
      totals.unread += entry.unread?.length ?? 0;
      if (entry.unread?.length) {
        unread.push({ platform: nameOf(platform), file: entry.file, lines: toRanges(entry.unread).map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ") });
      }
    }
    return totals;
  };
  const android = side(input.androidPath, "android");
  const ios = side(input.iosPath, "ios");
  return {
    version: 1,
    complete: android.unread + ios.unread === 0 && [android, ios].every((item) => item.removedSent >= item.removedLines),
    passes: input.passes ?? 1,
    auditedWith: budgetModelLabel(),
    ...(input.secondPassLines !== undefined ? { secondPassLines: input.secondPassLines } : {}),
    android,
    ios,
    notScanned: notScanned.sort((left, right) => left.reason.localeCompare(right.reason) || left.platform.localeCompare(right.platform) || left.file.localeCompare(right.file)),
    unread,
  };
}

export const COVERAGE_HEADING = "## New code coverage";

/** The section at the top of the report, before the first module. */
export function coverageMarkdown(coverage: NewCodeCoverage): string {
  const { android, ios } = coverage;
  const unreadLines = android.unread + ios.unread;
  const unreadRemoved = android.removedLines + ios.removedLines - android.removedSent - ios.removedSent;
  const row = (label: string, pick: (side: PlatformCoverage) => number) => `| ${label} | ${pick(android)} | ${pick(ios)} | ${pick(android) + pick(ios)} |`;
  const out = [
    COVERAGE_HEADING,
    "",
    coverage.complete
      ? "**Complete.** Every new line of app code, and every removed one, was sent to the audit."
      : `**Incomplete.** ${unreadLines} new and ${unreadRemoved} removed line(s) of app code were not read, so findings there are missing.`,
    "",
    "| | Android | iOS | Total |",
    "|---|---|---|---|",
    row("Changed files", (side) => side.files),
    row("New lines", (side) => side.newLines),
    row("New lines sent to the audit", (side) => side.sent),
    row("Blank, import and comment lines (skipped on purpose)", (side) => side.skipped),
    row("Lines in files the audit does not read (listed below)", (side) => side.outside),
    row("New lines of code not read", (side) => side.unread),
    row("Removed lines of code", (side) => side.removedLines),
    row("Removed lines sent to the audit", (side) => side.removedSent),
    "",
  ];
  if (coverage.passes > 1) out.push(`The first pass had left ${coverage.secondPassLines ?? 0} new line(s) of code unread and did not look at removed code. A second pass audited only those and added its findings to this report.`, "");
  out.push("This shows what was read, not that every problem was found. Binary files such as images are not counted.", "");
  if (coverage.unread.length > 0) {
    out.push("### New code not read", "", "| Platform | File | Lines |", "|---|---|---|", ...coverage.unread.map((item) => `| ${item.platform} | \`${item.file}\` | ${item.lines} |`), "");
  }
  if (coverage.notScanned.length > 0) {
    out.push("### Changed files the audit does not read", "", "| Platform | File | New lines | Reason |", "|---|---|---|---|", ...coverage.notScanned.map((item) => `| ${item.platform} | \`${item.file}\` | ${item.lines} | ${item.reason} |`), "");
  }
  return out.join("\n").trimEnd();
}

/** True for a report completed by a second pass of other models or prompts than today's: that pass is worth redoing. */
export function secondPassOutdated(coverage: Partial<NewCodeCoverage>): boolean {
  return coverage.passes === 2 && coverage.auditedWith !== budgetModelLabel();
}

/** Puts the coverage section before the first module, replacing an earlier one. */
export function withCoverage(markdown: string, coverage: NewCodeCoverage): string {
  const at = markdown.search(/^# Business logic audit — /m);
  const body = at >= 0 ? markdown.slice(at) : markdown;
  const before = (at >= 0 ? markdown.slice(0, at) : "").split(COVERAGE_HEADING)[0].trim();
  return `${before ? `${before}\n\n` : ""}${coverageMarkdown(coverage)}\n\n${body}`;
}
