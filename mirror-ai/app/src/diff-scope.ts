/**
 * New-code audit: only the code a pull request from the audited branch into a base
 * branch would add. Each repository is compared with the point where it left the
 * base (`git diff <base>...HEAD`, what Bitbucket shows on a PR), and only added and
 * changed lines count here; what a branch removed is audited apart (removed-code.ts).
 *
 * Within a module, the platform whose code changed shows only its changed files.
 * The other platform's code for the same module is attached unchanged, as the
 * reference to compare with: if Android changed and iOS did not, the new Android
 * code is compared with the existing iOS code of that module. A finding stays only
 * when it cites at least one changed line. A module with no changed file is skipped.
 *
 * Turned on by MIRROR_AI_BASE_BRANCH (both repos) or MIRROR_AI_ANDROID_BASE_BRANCH /
 * MIRROR_AI_IOS_BASE_BRANCH. MIRROR_AI_DIFF_REFERENCE_FILES caps the reference files
 * (default 12 when that platform has no change in the module, 4 when it does).
 */
import { spawnSync } from "node:child_process";

export type Ranges = [number, number][];

export interface RepoDiff {
  base: string;
  mergeBase: string;
  head: string;
  /** Added or changed source files (path relative to the repo root) with their new line ranges. */
  files: Map<string, Ranges>;
  addedLines: number;
}

export interface DiffScope {
  android: RepoDiff;
  ios: RepoDiff;
}

export function git(repo: string, args: string[], timeout = 120_000): { ok: boolean; out: string } {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout, maxBuffer: 512 * 1024 * 1024 });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
}

/** The base branch for one platform, or "" when the audit covers the whole code. */
export function baseBranchFor(platform: "android" | "ios", env: NodeJS.ProcessEnv = process.env): string {
  const own = platform === "android" ? env.MIRROR_AI_ANDROID_BASE_BRANCH : env.MIRROR_AI_IOS_BASE_BRANCH;
  return (own ?? env.MIRROR_AI_BASE_BRANCH ?? "").trim();
}

export function diffModeOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(baseBranchFor("android", env) || baseBranchFor("ios", env));
}

/** New line ranges per file from `git diff -U0` output; files with only deletions are left out. */
export function parseUnifiedDiff(text: string): Map<string, Ranges> {
  const files = new Map<string, Ranges>();
  let current: string | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      current = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count === 0) continue;
      const list = files.get(current) ?? [];
      list.push([start, start + count - 1]);
      files.set(current, list);
    }
  }
  return files;
}

/** The commit on `base` that HEAD branched from, fetching history when the clone is shallow. */
function mergeBaseOf(repo: string, base: string): { ref: string; mergeBase: string } | null {
  const refs = [`origin/${base}`, base];
  git(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const ref of refs) {
      const found = git(repo, ["merge-base", ref, "HEAD"]);
      if (found.ok && found.out) return { ref, mergeBase: found.out };
    }
    if (git(repo, ["rev-parse", "--is-shallow-repository"]).out !== "true") break;
    // A shallow clone has no common ancestor yet: fetch the full history once.
    git(repo, ["fetch", "--quiet", "--no-tags", "--unshallow", "origin"], 600_000);
    git(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], 600_000);
  }
  return null;
}

export function repoDiff(repo: string, base: string): RepoDiff {
  const found = mergeBaseOf(repo, base);
  if (!found) throw new Error(`New-code audit: no common commit between ${base} and the audited branch in ${repo}. Check the base branch name.`);
  const head = git(repo, ["rev-parse", "HEAD"]).out;
  const diff = git(repo, ["diff", "-U0", "--no-color", "--no-ext-diff", "-M", "--diff-filter=AMR", found.mergeBase, "HEAD"]);
  if (!diff.ok) throw new Error(`New-code audit: git diff ${base}...HEAD failed in ${repo}.`);
  const files = parseUnifiedDiff(diff.out);
  let addedLines = 0;
  for (const ranges of files.values()) for (const [from, to] of ranges) addedLines += to - from + 1;
  return { base, mergeBase: found.mergeBase, head, files, addedLines };
}

let cached: { key: string; scope: DiffScope | null } | null = null;

/** Set for a second pass: only these new lines are in scope, everything else counts as existing code. */
let only: { android: Map<string, Ranges>; ios: Map<string, Ranges> } | null = null;
export function limitDiffTo(lines: typeof only): void {
  only = lines;
}

function limited(scope: DiffScope | null): DiffScope | null {
  if (!scope || !only) return scope;
  const side = (repo: RepoDiff, files: Map<string, Ranges>): RepoDiff => ({
    ...repo,
    files,
    addedLines: [...files.values()].flat().reduce((sum, [from, to]) => sum + to - from + 1, 0),
  });
  return { android: side(scope.android, only.android), ios: side(scope.ios, only.ios) };
}

/** The new-code scope of this audit, or null for a whole-code audit. */
export function diffScope(androidPath: string, iosPath: string, env: NodeJS.ProcessEnv = process.env): DiffScope | null {
  const key = [androidPath, iosPath, baseBranchFor("android", env), baseBranchFor("ios", env)].join("|");
  if (cached?.key === key) return limited(cached.scope);
  let scope: DiffScope | null = null;
  if (diffModeOn(env)) {
    const empty = (base: string): RepoDiff => ({ base, mergeBase: "", head: "", files: new Map(), addedLines: 0 });
    const androidBase = baseBranchFor("android", env);
    const iosBase = baseBranchFor("ios", env);
    scope = {
      android: androidBase ? repoDiff(androidPath, androidBase) : empty(""),
      ios: iosBase ? repoDiff(iosPath, iosBase) : empty(""),
    };
  }
  cached = { key, scope };
  return limited(scope);
}

/** For tests: forget the computed scope. */
export function clearDiffScope(): void {
  cached = null;
  only = null;
}

export function inRanges(line: number, ranges: Ranges | undefined): boolean {
  return !!ranges && ranges.some(([from, to]) => line >= from && line <= to);
}

/** The ranges of a file, matching by path suffix when a citation is relative to a sub-folder. */
export function rangesFor(files: Map<string, Ranges>, file: string): Ranges | undefined {
  const exact = files.get(file);
  if (exact) return exact;
  for (const [path, ranges] of files) if (path.endsWith(`/${file}`) || file.endsWith(`/${path}`)) return ranges;
  return undefined;
}

/** Marks changed lines of a compacted body ("12|code") as ">12|code". */
export function markChanged(body: string, ranges: Ranges | undefined): string {
  if (!ranges?.length) return body;
  return body
    .split("\n")
    .map((line) => {
      const match = /^(\d+)\|/.exec(line);
      return match && inRanges(Number(match[1]), ranges) ? `>${line}` : line;
    })
    .join("\n");
}

/**
 * Keeps the compacted lines within `context` lines of a changed line, joined by
 * markers naming the omitted original lines, so a large shared file shows its new
 * code (with the code around it) and not the whole file.
 */
export function focusOnChanges(body: string, ranges: Ranges, context = 40): string {
  const lines = body.split("\n");
  const numberOf = (line: string) => Number(/^>?(\d+)\|/.exec(line)?.[1] ?? 0);
  const keep = new Uint8Array(lines.length);
  let hits = 0;
  lines.forEach((line, index) => {
    if (!inRanges(numberOf(line), ranges)) return;
    hits++;
    for (let at = Math.max(0, index - context); at <= Math.min(lines.length - 1, index + context); at++) keep[at] = 1;
  });
  if (hits === 0) return body;
  const out: string[] = [];
  let gapStart = -1;
  for (let index = 0; index < lines.length; index++) {
    if (keep[index]) {
      if (gapStart >= 0) {
        out.push(`[… original lines ${numberOf(lines[gapStart])}-${numberOf(lines[index - 1])} not shown (unchanged) …]`);
        gapStart = -1;
      }
      out.push(lines[index]);
    } else if (gapStart < 0) gapStart = index;
  }
  if (gapStart >= 0) out.push(`[… original lines ${numberOf(lines[gapStart])}-${numberOf(lines[lines.length - 1])} not shown (unchanged) …]`);
  return out.join("\n");
}

const CITATION = /([A-Za-z0-9_./+-]+\.[A-Za-z0-9]+):(\d+)(?:\s*-\s*(\d+))?/g;

/** Whether any `path:line` citation in the text falls on a changed line of that platform. */
export function citesChange(text: string, files: Map<string, Ranges>): boolean {
  for (const match of text.matchAll(CITATION)) {
    const ranges = rangesFor(files, match[1].replace(/^(Android|iOS):/, ""));
    if (!ranges) continue;
    const from = Number(match[2]);
    const to = Math.max(from, Number(match[3] ?? from));
    if (ranges.some(([start, end]) => from <= end && to >= start)) return true;
  }
  return false;
}

/** A candidate or row touches new code when an Android citation hits an Android change or an iOS one an iOS change. */
export function touchesNewCode(android: string, ios: string, scope: DiffScope): boolean {
  return citesChange(`${android} ${ios}`, new Map([...scope.android.files, ...scope.ios.files]));
}

/** Part of a saved report's identity: the base branches and merge-base commits, or "" for a whole-code audit. */
export function diffIdentity(androidPath: string, iosPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const scope = diffScope(androidPath, iosPath, env);
  if (!scope) return "";
  // "whole-files": sections saved when large changed files were still cut short must not be reused.
  const part = only ? `|only:${JSON.stringify([[...only.android], [...only.ios]])}` : "";
  return `\u0000new-code:${scope.android.base}@${scope.android.mergeBase}|${scope.ios.base}@${scope.ios.mergeBase}|whole-files${part}`;
}

/** A line that opens a declaration (function, type, extension), in Kotlin, Java or Swift. */
export const DECLARATION = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|internal|protected|open|override|final|static|suspend|inline|data|sealed|abstract|fileprivate|mutating|async|class|@MainActor)\s+)*(?:fun|func|class|struct|enum|object|interface|protocol|extension|init)\b/;

/**
 * Whether a changed file's new code belongs to a module: the file is named for the
 * module, or one of its search terms appears on a changed line or on the line that
 * opens the function or type the change sits in. A shared file (a constants list,
 * the API service, the DI module) that names every module then counts only for the
 * modules its new lines are about, not for its neighbours.
 */
export function changeIsAbout(relativePath: string, text: string, ranges: Ranges, keywords: string[]): boolean {
  const needles = keywords.map((keyword) => keyword.toLowerCase()).filter(Boolean);
  if (needles.length === 0) return true;
  const pathLower = relativePath.toLowerCase();
  if (needles.some((needle) => pathLower.includes(needle.replace(/_/g, "")))) return true;
  const lines = text.split(/\r?\n/);
  const hit = (line: string | undefined) => !!line && needles.some((needle) => line.toLowerCase().includes(needle));
  for (const [from, to] of ranges) {
    for (let at = from; at <= to; at++) if (hit(lines[at - 1])) return true;
    // The enclosing declaration: the nearest line above the change that opens a function or type.
    for (let at = from - 1; at >= Math.max(1, from - 120); at--) {
      if (DECLARATION.test(lines[at - 1] ?? "")) {
        if (hit(lines[at - 1])) return true;
        break;
      }
    }
  }
  return false;
}

/** Reference-file cap for one platform of a module. */
export function referenceCap(platformChanged: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const explicit = Number(env.MIRROR_AI_DIFF_REFERENCE_FILES);
  const base = Number.isFinite(explicit) && explicit >= 0 ? explicit : 12;
  return platformChanged ? Math.min(base, 4) : base;
}

/**
 * Removes finding rows (BL-, SEC-) that cite no changed line, and renumbers the
 * rows left in each table. Rows that cite no `path:line` at all are kept: the
 * verifier was told to keep only new-code findings, and nothing here can say otherwise.
 */
export function dropUnchangedRows(section: string, scope: DiffScope): { text: string; dropped: number } {
  let dropped = 0;
  const lines = section.split("\n");
  const out: string[] = [];
  const counters = new Map<string, number>();
  for (const line of lines) {
    const match = /^\|\s*\**((BL|SEC)-\d+[a-z]*)\**\s*\|/.exec(line);
    if (!match) {
      if (!line.trim().startsWith("|")) counters.clear();
      out.push(line);
      continue;
    }
    const cited = [...line.matchAll(CITATION)].length > 0;
    if (cited && !touchesNewCode(line, line, scope)) {
      dropped++;
      continue;
    }
    const prefix = match[2];
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    out.push(line.replace(match[1], `${prefix}-${String(next).padStart(2, "0")}`));
  }
  return { text: out.join("\n"), dropped };
}

/** Summary for run.json and the report notes. */
export function diffSummary(scope: DiffScope): { android: { base: string; mergeBase: string; head: string; files: number; lines: number }; ios: { base: string; mergeBase: string; head: string; files: number; lines: number } } {
  const one = (repo: RepoDiff) => ({ base: repo.base, mergeBase: repo.mergeBase, head: repo.head, files: repo.files.size, lines: repo.addedLines });
  return { android: one(scope.android), ios: one(scope.ios) };
}
