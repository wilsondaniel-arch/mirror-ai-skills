/**
 * New-code audit, the other half of a diff: code the branch deleted or replaced.
 * An added-lines audit cannot see a validation or a security check that was taken
 * out, so removed lines get one section of their own ("Removed code"), shown as
 * the diff around them: what went, what replaced it, and the code that stayed.
 *
 *   -120|old code        removed (the number is the line in the base version)
 *   ~120|old code        removed here, but the same line is added elsewhere (moved)
 *   >118|new code        added on this branch
 *   117|code             unchanged
 */
import { git, type DiffScope, type Ranges, type RepoDiff } from "./diff-scope.ts";
import { isTestPath } from "./misc-scope.ts";
import type { ModuleDef } from "./types.ts";

export const REMOVED_MODULE_ID = "removed-code";
export const REMOVED_MODULE_LABEL = "Removed code";
const CONTEXT_LINES = 12;
const SOURCE = /\.(kt|kts|java|swift)$/;
/** Shorter lines (`}`, `return`) repeat everywhere, so a repeat says nothing about a move. */
const MOVED_MIN_LENGTH = 12;

export function isRemovedDef(def: Pick<ModuleDef, "id">): boolean {
  return def.id === REMOVED_MODULE_ID;
}

export interface RemovedFile {
  relativePath: string;
  /** The whole file is gone: citations use the old line numbers. */
  deleted: boolean;
  body: string;
  /** Lines a finding may cite: the shown region in the current file, and the removed lines' old numbers. */
  anchors: Ranges;
  /** Old line numbers of removed code (blank, import and comment lines left out). */
  removed: number[];
  moved: number;
}

const noCode = (text: string) => /^\s*$|^\s*(\/\/|\/\*|\*)|^\s*(import|package|@file:)\s/.test(text);
const tidy = (text: string) => text.replace(/\s+$/, "").replace(/^ {4}|\t/g, " ");

/** Files with removed code from `git diff` output (any context size). */
export function parseRemoved(diff: string): RemovedFile[] {
  const lines = diff.split("\n");
  const added = new Set<string>();
  let inHunk = 0;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) inHunk = 0;
    else if (line.startsWith("@@")) inHunk = 1;
    else if (inHunk && line.startsWith("+") && line.trim().length > MOVED_MIN_LENGTH) added.add(line.slice(1).trim());
  }
  const out: RemovedFile[] = [];
  let oldPath = "";
  let file: RemovedFile | null = null;
  let hunk: { text: string[]; from: number; to: number; removed: number[]; moved: number } | null = null;
  let oldLine = 0;
  let newLine = 0;
  const closeHunk = () => {
    if (file && hunk && hunk.removed.length > 0) {
      file.body += `${file.body ? "\n" : ""}[… next change …]\n${hunk.text.join("\n")}`;
      if (!file.deleted && hunk.to >= hunk.from) file.anchors.push([hunk.from, hunk.to]);
      file.anchors.push([Math.min(...hunk.removed), Math.max(...hunk.removed)]);
      file.removed.push(...hunk.removed);
      file.moved += hunk.moved;
    }
    hunk = null;
  };
  const closeFile = () => {
    closeHunk();
    if (file && file.removed.length > 0) out.push(file);
    file = null;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      closeFile();
      continue;
    }
    if (!hunk && line.startsWith("--- ")) {
      oldPath = line.slice(4).trim().replace(/^a\//, "");
      continue;
    }
    if (!hunk && line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      const deleted = target === "/dev/null";
      const relativePath = deleted ? oldPath : target.replace(/^b\//, "");
      file = SOURCE.test(relativePath) && !isTestPath(relativePath) ? { relativePath, deleted, body: "", anchors: [], removed: [], moved: 0 } : null;
      continue;
    }
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (head) {
      closeHunk();
      if (!file) continue;
      oldLine = Number(head[1]);
      newLine = Number(head[2]);
      hunk = { text: [], from: newLine, to: newLine + (head[3] === undefined ? 1 : Number(head[3])) - 1, removed: [], moved: 0 };
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1);
    if (line.startsWith("-")) {
      if (!noCode(text)) {
        const moved = text.trim().length >= MOVED_MIN_LENGTH && added.has(text.trim());
        hunk.text.push(`${moved ? "~" : "-"}${oldLine}|${tidy(text)}`);
        hunk.removed.push(oldLine);
        if (moved) hunk.moved++;
      }
      oldLine++;
    } else if (line.startsWith("+")) {
      if (!noCode(text)) hunk.text.push(`>${newLine}|${tidy(text)}`);
      newLine++;
    } else if (line.startsWith(" ")) {
      if (!noCode(text)) hunk.text.push(`${newLine}|${tidy(text)}`);
      oldLine++;
      newLine++;
    }
  }
  closeFile();
  return out;
}

const cache = new Map<string, RemovedFile[]>();

export function removedFiles(repoPath: string, diff: RepoDiff): RemovedFile[] {
  if (!diff.mergeBase) return [];
  const key = `${repoPath}|${diff.mergeBase}|${diff.head}`;
  const known = cache.get(key);
  if (known) return known;
  const result = git(repoPath, ["diff", `-U${CONTEXT_LINES}`, "--no-color", "--no-ext-diff", "-M", "--diff-filter=MDR", diff.mergeBase, diff.head || "HEAD"]);
  if (!result.ok) throw new Error(`New-code audit: the removed code of ${repoPath} could not be read.`);
  const files = parseRemoved(result.out);
  cache.set(key, files);
  return files;
}

/** The "Removed code" section, or null when the branch removed no app code. */
export function removedCodeDef(androidPath: string, iosPath: string, scope: DiffScope): ModuleDef | null {
  const android = removedFiles(androidPath, scope.android).map((file) => file.relativePath);
  const ios = removedFiles(iosPath, scope.ios).map((file) => file.relativePath);
  if (android.length + ios.length === 0) return null;
  return { id: REMOVED_MODULE_ID, label: REMOVED_MODULE_LABEL, keywords: [], files: { android, ios }, ordered: true };
}

/** The scope findings of the Removed code section are checked against: the changed regions, old and new numbers. */
export function removedScope(androidPath: string, iosPath: string, scope: DiffScope): DiffScope {
  const anchors = (files: RemovedFile[]) => new Map(files.map((file) => [file.relativePath, file.anchors]));
  return {
    android: { ...scope.android, files: anchors(removedFiles(androidPath, scope.android)) },
    ios: { ...scope.ios, files: anchors(removedFiles(iosPath, scope.ios)) },
  };
}

export function removedBriefLines(): string[] {
  return [
    `Module: **${REMOVED_MODULE_LABEL}** — code this branch deleted or replaced since its base branch, on both platforms.`,
    '- The source is a diff. Before each line number, "-" marks a removed line (the number is its line in the base version), "~" a removed line that is added again elsewhere on this branch (moved, not lost), ">" an added line; other lines are unchanged.',
    "- Look for behaviour that was lost: a validation, a permission, login or session check, masking or encryption, error handling, a request field or header, a limit, or a user-visible state that the new code no longer has.",
    "- For this module a finding may rest on removed lines alone; this replaces the rule that a finding must cite a new line. Do not report a removal whose replacement shown here keeps the behaviour, a pure move or rename, or removed logging, comments and dead code.",
    "- The two platforms' removals are usually unrelated. Compare them only when they are the same feature; otherwise write \"not affected\" for the other platform.",
    "- Cite the current file at an unchanged or added line next to the removal. Cite the removed line's own number only when the whole file was deleted. Say what was removed in the finding.",
    "- When the replacement may live in code that is not shown, use confidence Potential and say what to check.",
  ];
}
