/**
 * Mirror AI uses the audited commits internally (cache keys, resuming a run,
 * comparing two checks for the trend) but never shows them: reports, logs,
 * Jira and emails name the branch only. scrubCommits is the safety net for
 * report text, in case a model writes a commit it found by itself.
 */

/** Removes commit hashes from text: "branch @ `abc1234`", "commit abc1234…", and any bare 40-character SHA. */
export function scrubCommits(text: string): string {
  return text
    .replace(/[ \t]*@[ \t]*`?\b[0-9a-f]{7,40}\b`?/gi, "")
    .replace(/\b(?:commit|sha|revision|rev)\b[ \t]*[:=#]?[ \t]*`?\b[0-9a-f]{7,40}\b`?/gi, (match) => match.replace(/[:=#]?[ \t]*`?\b[0-9a-f]{7,40}\b`?$/i, "").trimEnd())
    .replace(/`?\b[0-9a-f]{40}\b`?/gi, "");
}
