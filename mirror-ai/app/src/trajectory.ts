/**
 * Trajectory: did the app get better or worse since the last check?
 *
 * Compares one run's summary.json with earlier runs of the same app (each
 * module against the latest earlier run where that module was audited) and
 * classifies every finding as fixed, new, came back, or still open. Bigger
 * problems count more (the summary weight: severity x confidence). When the
 * list of files changed between the two commits is known, a finding that
 * appears or disappears in a file nobody touched is discounted as checker
 * noise rather than real change.
 *
 *   T = 100 * (gain - loss) / max(weight before, weight now, 20)   in -100 .. +100
 *
 * Positive is better. Within +-noise (default 5) is "about the same".
 *
 *   node --experimental-strip-types src/trajectory.ts --current <run dir> --history <reports/<app> dir>
 *     [--android-repo <path>] [--ios-repo <path>] [--modules-index <file>] [--out trajectory.json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { claudeJudge, reportRows, shortlist, type EarlierRow, type JudgeFn, type JudgeItem, type Judgement } from "./logic-judge.ts";
import { CONFIDENCE_FACTOR, type Confidence, type ModuleSummary, type ReportSummary, type SecuritySeverity } from "./report-summary.ts";

export interface RunMetaLite {
  app?: string;
  market?: string;
  date: string;
  scope: "project" | "modules";
  modules?: string[];
  folder?: string;
  sessionId?: string;
  android?: { branch?: string; commit?: string };
  ios?: { branch?: string; commit?: string };
  branch?: string;
  reportUrl?: string;
  jiraKey?: string;
  jiraUrl?: string;
  /** New-code audit (only what a branch adds since its base): never a trend baseline. */
  diff?: { android?: { base?: string }; ios?: { base?: string } };
}

/** A new-code audit covers only one branch's changes, so it says nothing about the whole app's health. */
export function isNewCodeRun(meta: Pick<RunMetaLite, "diff">): boolean {
  return Boolean(meta.diff?.android?.base || meta.diff?.ios?.base);
}

export interface Run {
  folder: string;
  meta: RunMetaLite;
  summary: ReportSummary;
}

/** One finding, parity or security, in a form two runs can be matched on. */
export interface Item {
  id: string;
  /** High / Medium / Low, or Critical … Info for security. */
  severity: string;
  module: string;
  kind: string;
  area: string;
  files: string[];
  fingerprint: string;
  weight: number;
  /** A High parity finding, or a Critical/High security finding. */
  big: boolean;
  /** A Critical/High security finding. */
  serious: boolean;
  /** Rule + cited lines, for security findings that carry a rule. */
  ruleKey?: string;
  /** The security rule (SR-…), when the finding has one. */
  rule?: string;
}

/** Files changed between two commits on one platform, or null when unknown. */
export type ChangedFiles = (from: string | undefined, to: string | undefined, platform: "android" | "ios") => Set<string> | null;

export interface ModuleTrend {
  key: string;
  label: string;
  /** No earlier run audited this module. */
  firstCheck: boolean;
  /** This run could not produce the module. */
  failed: boolean;
  /** Both platforms are on the same commits as the baseline. */
  noCodeChange: boolean;
  baselineDate: string | null;
  baselineFolder: string | null;
  scoreBefore: number | null;
  scoreAfter: number | null;
  weightBefore: number;
  weightAfter: number;
  gain: number;
  loss: number;
  /** -100 .. +100, positive is better; null when there is nothing to compare. */
  percent: number | null;
  direction: "better" | "worse" | "same" | null;
  newProblems: number;
  fixed: number;
  cameBack: number;
  newSerious: number;
  bigOpen: number;
  bigOpenBefore: number;
  /** The rows behind newProblems / fixed / cameBack, for the trend report. */
  problems: {
    added: ProblemRow[];
    fixed: ProblemRow[];
    cameBack: ProblemRow[];
    stillOpen: OpenRow[];
    /** "New" by matching, but the logic check found the same problem in an earlier report: not new. */
    seenBefore: JudgedRow[];
    /** "New" by matching; the logic check found the same area in an earlier report, behaving differently now. */
    changed: JudgedRow[];
  };
  /** Problem counts per type (Logic / UI / API / Security), last check and now. */
  mix: Record<string, { before: number; now: number }>;
  /** This section's health in every run that audited it (oldest first, one point per day). */
  history: { date: string; folder: string; score: number }[];
}

/** One problem as the trend report lists it. */
/** A problem the logic check moved out of "new", with what it matched. */
export interface JudgedRow extends ProblemRow {
  /** "<report> · <section> <id>" of the earlier finding. */
  previous: string | null;
  logicNow: string;
  reason: string;
}

/** Where an earlier report described the same problem: its run folder, section and row ID. */
export interface EarlierRef {
  folder: string;
  section: string;
  id: string;
  /** The earlier run's session, when known: folder names can repeat across products. */
  session?: string;
}

export interface ProblemRow {
  section: string;
  id: string;
  severity: string;
  kind: string;
  area: string;
  files: string[];
  serious: boolean;
  /** The earlier finding this is the same problem as (still open, came back, or seen before by the logic check). */
  earlier?: EarlierRef;
  /** What this problem added to the module's loss (new problems only), so a later reclassification can take it back. */
  loss?: number;
}

/** A problem still open now, with how long it has been open. */
export interface OpenRow extends ProblemRow {
  /** Date of the first check that found it. */
  since: string;
  /** How many checks have found it, this one included. */
  checks: number;
}

export interface Trajectory {
  version: 1;
  app: string;
  market: string;
  date: string;
  scope: "project" | "modules";
  folder: string;
  /** Branch audited on each platform (the same name twice when they match). */
  /** The Ark workspace the audit ran in, when known. */
  workspace: string | null;
  androidBranch: string | null;
  iosBranch: string | null;
  reportUrl: string | null;
  /** The published trend-report.html, when known (set by notify.ts from publish.json). */
  trendUrl?: string | null;
  jiraKey: string | null;
  jiraUrl: string | null;
  /** Total sections in the app (for "2 of 41 sections"). */
  totalSections: number | null;
  /** Date of the earliest baseline used, or null on a first check. */
  comparedWith: string | null;
  firstCheck: boolean;
  noCodeChange: boolean;
  percent: number | null;
  direction: "better" | "worse" | "same" | null;
  healthBefore: number | null;
  healthAfter: number | null;
  newProblems: number;
  fixed: number;
  cameBack: number;
  newSerious: number;
  bigOpen: number;
  bigOpenBefore: number;
  modules: ModuleTrend[];
  /** Files changed since the last check, per platform; null when the commits could not be compared. */
  codeChanges: { android: number | null; ios: number | null };
  /** Files with the most open problems now (all sections in this run). */
  hotspots: { file: string; platform: "android" | "ios" | "other"; open: number; big: number }[];
  /** Problem counts per type over the compared sections, last check and now. */
  mix: Record<string, { before: number; now: number }>;
  /** Problems open across the most checks (oldest first). */
  longestOpen: OpenRow[];
  /** Problems the logic check found in an earlier report (not counted as new). */
  seenBefore: number;
  /** Problems in an earlier report's area that now behave differently. */
  changedProblems: number;
  /** How the logic check went: done / skipped / failed, how many it judged. */
  logicCheck: { status: "done" | "partial" | "skipped" | "failed"; judged: number; of: number; note: string } | null;
  /** Health of the sections checked in this run, in every run that audited them (oldest first, one point per day). */
  healthHistory: { date: string; folder: string; score: number }[];
  /** Module runs only: the whole app now (latest result per section) against the last full check. */
  wholeApp: { percent: number; direction: "better" | "worse" | "same"; since: string; notRechecked: number } | null;
}

export const NOISE = Number(process.env.MIRROR_AI_TREND_NOISE ?? 5);
const SECURITY_WEIGHT: Record<SecuritySeverity, number> = { Critical: 15, High: 10, Medium: 4, Low: 1, Info: 0 };
/** How much a fix or a new problem counts when its files did not change (likely checker noise). */
const UNTOUCHED_FIX = 0.25;
const UNTOUCHED_NEW = 0.3;
/** When the changed files are unknown (commit not fetchable). */
const UNKNOWN = 0.6;
const CAME_BACK = 1.5;
const MIN_DENOMINATOR = 20;
const SECURITY_MODULE_KEY = "appwidesecurity";

const round1 = (value: number) => Math.round(value * 10) / 10;

/** The findings of one module as matchable items; security duplicates are left out. */
export function itemsOf(module: ModuleSummary): Item[] {
  const items: Item[] = module.findings
    .filter((finding) => finding.kind !== "security")
    .map((finding) => ({
      module: module.key,
      id: finding.id,
      severity: finding.severity,
      kind: finding.kind,
      area: finding.area,
      files: finding.files,
      fingerprint: finding.fingerprint,
      weight: finding.weight,
      big: finding.severity === "High",
      serious: false,
    }));
  for (const finding of module.security?.findings ?? []) {
    if (finding.duplicateOf) continue;
    const weight = round1(SECURITY_WEIGHT[finding.severity] * (CONFIDENCE_FACTOR[finding.confidence as Confidence] ?? 0.5));
    if (weight === 0) continue;
    const serious = finding.severity === "Critical" || finding.severity === "High";
    items.push({
      module: module.key,
      id: finding.id,
      severity: finding.severity,
      kind: "security",
      area: `${finding.domain} ${finding.id}`,
      files: finding.files,
      fingerprint: finding.fingerprint,
      weight,
      big: serious,
      serious,
      ...(finding.rule && finding.rule !== "NEW" ? { rule: finding.rule } : {}),
      ...(finding.rule && finding.rule !== "NEW" && finding.locations?.length ? { ruleKey: `${finding.rule}|${finding.locations.join(",")}` } : {}),
    });
  }
  return items;
}

function tokens(text: string): Set<string> {
  // Row IDs (BL-07, SEC-01) are renumbered every run, so they say nothing about sameness.
  return new Set(text.replace(/\b[a-z]{2,5}-\d+\b/gi, " ").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2));
}

/** The endpoint an API row is about: its first `code` token, e.g. initiateBillPayment. */
function endpointOf(area: string): string {
  return (/`([^`]+)`/.exec(area)?.[1] ?? area).trim().toLowerCase();
}

function overlap(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const value of left) if (right.has(value)) shared++;
  return shared / (left.size + right.size - shared);
}

/** Same finding in two runs: same fingerprint, same security rule at the same lines, or same kind with mostly the same files and wording. */
/**
 * Same problem in two runs. Each run rewords and renumbers its rows, so:
 * - business logic / UI: mostly the same wording, or a shared file and related wording;
 * - API rows: the same endpoint (`topup` is not `voucher-topup`);
 * - security rows: their text is only the category ("Client-side trust"), so the rule
 *   (when both have one) must agree and most cited files must be shared.
 */
export function sameFinding(left: Item, right: Item): boolean {
  if (left.kind !== right.kind) return false;
  if (left.fingerprint === right.fingerprint) return true;
  if (left.ruleKey && left.ruleKey === right.ruleKey) return true;
  const files = overlap(new Set(left.files), new Set(right.files));
  if (left.kind === "security") {
    if (left.rule && right.rule && left.rule !== right.rule) return false;
    return files >= 0.5;
  }
  if (left.kind.startsWith("api")) return endpointOf(left.area) === endpointOf(right.area);
  const words = overlap(tokens(left.area), tokens(right.area));
  const sharedFile = left.files.some((file) => right.files.includes(file));
  return words >= 0.5 || (sharedFile && words >= 0.4);
}

/** Pairs each current item with at most one earlier item, exact fingerprints first. */
export function matchItems(before: Item[], after: Item[]): { pairs: [Item, Item][]; added: Item[]; removed: Item[] } {
  const used = new Set<number>();
  const pairs: [Item, Item][] = [];
  const pending: Item[] = [];
  for (const item of after) {
    const index = before.findIndex((old, i) => !used.has(i) && old.fingerprint === item.fingerprint && old.kind === item.kind);
    if (index >= 0) {
      used.add(index);
      pairs.push([before[index], item]);
    } else pending.push(item);
  }
  const added: Item[] = [];
  for (const item of pending) {
    const index = before.findIndex((old, i) => !used.has(i) && sameFinding(old, item));
    if (index >= 0) {
      used.add(index);
      pairs.push([before[index], item]);
    } else added.push(item);
  }
  const removed = before.filter((_, i) => !used.has(i));
  return { pairs, added, removed };
}

/** Whether any of the item's files is among the changed paths (paths compared by suffix, as citations may be relative to a sub-folder). */
function touched(item: Item, changed: Set<string> | null): boolean | null {
  if (!changed) return null;
  for (const file of item.files) {
    for (const path of changed) if (path === file || path.endsWith(`/${file}`) || file.endsWith(`/${path}`)) return true;
  }
  return false;
}

function platformsChanged(item: Item, android: Set<string> | null, ios: Set<string> | null): boolean | null {
  const a = touched(item, android);
  const i = touched(item, ios);
  if (a === true || i === true) return true;
  if (a === null || i === null) return null;
  return false;
}

function directionOf(percent: number): "better" | "worse" | "same" {
  if (percent >= NOISE) return "better";
  if (percent <= -NOISE) return "worse";
  return "same";
}

function percentOf(gain: number, loss: number, before: number, after: number): number {
  const value = (100 * (gain - loss)) / Math.max(before, after, MIN_DENOMINATOR);
  return round1(Math.max(-100, Math.min(100, value)));
}

function scored(module: ModuleSummary): boolean {
  return module.score !== null || (module.key === SECURITY_MODULE_KEY && module.incompleteSections.length === 0);
}

/** The newest earlier run (strictly before `date`) in which the module was produced. */
function baselineFor(key: string, history: Run[], date: string): { run: Run; module: ModuleSummary } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const run = history[i];
    if (run.meta.date >= date) continue;
    const module = run.summary.modules.find((item) => item.key === key);
    if (module && scored(module)) return { run, module };
  }
  return null;
}

/** Every earlier finding of this module from runs older than the baseline (to spot problems that came back). */
/** Items of this module in runs before the baseline, newest run first, each with where it came from. */
function olderItems(key: string, history: Run[], baselineDate: string): (Item & { from: EarlierRef })[] {
  return history
    .filter((run) => run.meta.date < baselineDate)
    .sort((a, b) => b.meta.date.localeCompare(a.meta.date))
    .flatMap((run) =>
      run.summary.modules
        .filter((module) => module.key === key && scored(module))
        .flatMap((module) => itemsOf(module).map((item) => ({ ...item, from: { folder: run.folder, section: module.label, id: item.id, ...(run.meta.sessionId ? { session: run.meta.sessionId } : {}) } }))),
    );
}

export function platformOf(file: string): "android" | "ios" | "other" {
  if (/\.(swift|plist|m|h|xcconfig|entitlements|resolved|storyboard|xib)$/i.test(file) || /(^|\/)[^/]*-iOS\//.test(file)) return "ios";
  if (/\.(kt|kts|java|xml|gradle|pro|toml)$/i.test(file)) return "android";
  return "other";
}

export function typeOf(kind: string): string {
  if (kind === "business-logic") return "Logic";
  if (kind === "ui-divergent") return "UI";
  if (kind === "security") return "Security";
  return "API";
}

function mixOf(before: Item[], after: Item[]): Record<string, { before: number; now: number }> {
  const mix: Record<string, { before: number; now: number }> = {};
  for (const item of before) (mix[typeOf(item.kind)] ??= { before: 0, now: 0 }).before++;
  for (const item of after) (mix[typeOf(item.kind)] ??= { before: 0, now: 0 }).now++;
  return mix;
}

/** First check (strictly before `date`) that found this problem in this section, and how many checks found it. */
function openSince(item: Item, key: string, history: Run[], date: string): { since: string; checks: number } {
  let since = date;
  let checks = 1;
  for (const run of history) {
    if (run.meta.date >= date) continue;
    const module = run.summary.modules.find((entry) => entry.key === key && scored(entry));
    if (!module || !itemsOf(module).some((old) => sameFinding(old, item))) continue;
    if (run.meta.date < since) since = run.meta.date;
    checks++;
  }
  return { since, checks };
}

function sameCommits(left: RunMetaLite, right: RunMetaLite): boolean {
  return Boolean(left.android?.commit && left.ios?.commit && left.android.commit === right.android?.commit && left.ios.commit === right.ios?.commit);
}

/** Compares one module with its baseline. */
export function moduleTrend(current: ModuleSummary, meta: RunMetaLite, history: Run[], changedFiles: ChangedFiles): ModuleTrend {
  const after = scored(current) ? itemsOf(current) : [];
  const base = baselineFor(current.key, history, meta.date);
  const bigOpen = after.filter((item) => item.big).length;
  const empty: ModuleTrend = {
    key: current.key,
    label: current.label,
    firstCheck: !base,
    failed: !scored(current),
    noCodeChange: false,
    baselineDate: base?.run.meta.date ?? null,
    baselineFolder: base?.run.folder ?? null,
    scoreBefore: base?.module.score ?? null,
    scoreAfter: current.score,
    weightBefore: 0,
    weightAfter: round1(after.reduce((sum, item) => sum + item.weight, 0)),
    gain: 0,
    loss: 0,
    percent: null,
    direction: null,
    newProblems: 0,
    fixed: 0,
    cameBack: 0,
    newSerious: 0,
    bigOpen,
    bigOpenBefore: 0,
    problems: { added: [], fixed: [], cameBack: [], stillOpen: [], seenBefore: [], changed: [] },
    mix: mixOf([], after),
    history: [],
  };
  if (!base || !scored(current)) return empty;

  const before = itemsOf(base.module);
  const noCodeChange = sameCommits(base.run.meta, meta);
  const android = noCodeChange ? new Set<string>() : changedFiles(base.run.meta.android?.commit, meta.android?.commit, "android");
  const ios = noCodeChange ? new Set<string>() : changedFiles(base.run.meta.ios?.commit, meta.ios?.commit, "ios");
  const older = olderItems(current.key, history, base.run.meta.date);
  const { pairs, added, removed } = matchItems(before, after);

  let gain = 0;
  let loss = 0;
  let fixed = 0;
  let newProblems = 0;
  let cameBack = 0;
  let newSerious = 0;
  const row = (item: Item): ProblemRow => ({ section: current.label, id: item.id, severity: item.severity, kind: item.kind, area: item.area, files: item.files, serious: item.serious });
  const problems: ModuleTrend["problems"] = { added: [], fixed: [], cameBack: [], stillOpen: [], seenBefore: [], changed: [] };
  for (const [old, now] of pairs)
    problems.stillOpen.push({ ...row(now), earlier: { folder: base.run.folder, section: base.module.label, id: old.id, ...(base.run.meta.sessionId ? { session: base.run.meta.sessionId } : {}) }, ...openSince(now, current.key, history, meta.date) });
  for (const item of removed) {
    const changed = platformsChanged(item, android, ios);
    gain += item.weight * (changed === true ? 1 : changed === false ? UNTOUCHED_FIX : UNKNOWN);
    if (changed !== false) {
      fixed++;
      problems.fixed.push(row(item));
    }
  }
  for (const item of added) {
    const changed = platformsChanged(item, android, ios);
    // Back in a file nobody touched is the checker flickering, not a fix that broke again.
    const backFrom = changed !== false ? older.find((old) => sameFinding(old, item)) : undefined;
    const back = !!backFrom;
    const factor = changed === true ? 1 : changed === false ? UNTOUCHED_NEW : UNKNOWN;
    const contribution = item.weight * factor * (back ? CAME_BACK : 1);
    loss += contribution;
    if (back) {
      cameBack++;
      problems.cameBack.push({ ...row(item), earlier: backFrom!.from });
    } else if (changed !== false) {
      newProblems++;
      problems.added.push({ ...row(item), loss: contribution });
    }
    if (item.serious && changed !== false) newSerious++;
  }
  for (const [old, now] of pairs) {
    const delta = now.weight - old.weight;
    if (delta > 0) loss += delta;
    else gain -= delta;
  }
  const weightBefore = round1(before.reduce((sum, item) => sum + item.weight, 0));
  const percent = noCodeChange ? 0 : percentOf(gain, loss, weightBefore, empty.weightAfter);
  return {
    ...empty,
    noCodeChange,
    weightBefore,
    gain: round1(gain),
    loss: round1(loss),
    percent,
    direction: noCodeChange ? "same" : directionOf(percent),
    newProblems,
    fixed,
    cameBack,
    newSerious,
    bigOpenBefore: before.filter((item) => item.big).length,
    problems,
    mix: mixOf(before, after),
  };
}

/** Mean score of the given sections in every run that audited at least one of them, oldest first, one point per day (India time). */
function healthHistoryOf(keys: Set<string>, runs: Run[]): Trajectory["healthHistory"] {
  const points: Trajectory["healthHistory"] = [];
  const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  for (const run of runs) {
    const scores = run.summary.modules.filter((module) => keys.has(module.key) && module.score !== null).map((module) => module.score!);
    if (!scores.length) continue;
    const point = { date: run.meta.date, folder: run.folder, score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) };
    if (points.length && dayOf(points[points.length - 1].date) === dayOf(point.date)) points[points.length - 1] = point;
    else points.push(point);
  }
  return points;
}

const mean = (values: number[]) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null);

/** The whole app now (latest produced result per section, including this run) against the last full check before this run. */
function wholeAppSince(current: Run, history: Run[]): Trajectory["wholeApp"] {
  const full = [...history].reverse().find((run) => run.meta.scope === "project" && run.meta.date < current.meta.date);
  if (!full) return null;
  const latest = new Map<string, ModuleSummary>();
  for (const run of [...history.filter((item) => item.meta.date >= full.meta.date), current].sort((a, b) => a.meta.date.localeCompare(b.meta.date))) {
    for (const module of run.summary.modules) if (scored(module)) latest.set(module.key, module);
  }
  let gain = 0;
  let loss = 0;
  let before = 0;
  let after = 0;
  for (const old of full.summary.modules.filter(scored)) {
    const now = latest.get(old.key);
    if (!now) continue;
    const oldItems = itemsOf(old);
    const newItems = itemsOf(now);
    const { pairs, added, removed } = matchItems(oldItems, newItems);
    gain += removed.reduce((sum, item) => sum + item.weight * UNKNOWN, 0);
    loss += added.reduce((sum, item) => sum + item.weight * UNKNOWN, 0);
    for (const [o, n] of pairs) {
      const delta = n.weight - o.weight;
      if (delta > 0) loss += delta;
      else gain -= delta;
    }
    before += Math.max(oldItems.reduce((sum, item) => sum + item.weight, 0), MIN_DENOMINATOR);
    after += Math.max(newItems.reduce((sum, item) => sum + item.weight, 0), MIN_DENOMINATOR);
  }
  if (before === 0) return null;
  const percent = percentOf(gain, loss, before, after);
  const checked = new Set(current.summary.modules.filter(scored).map((module) => module.key));
  const notRechecked = full.summary.modules.filter((module) => scored(module) && !checked.has(module.key) && !module.miscellaneous && module.key !== SECURITY_MODULE_KEY).length;
  return { percent, direction: directionOf(percent), since: full.meta.date, notRechecked };
}

const GENERIC_BRANCH_ROOTS = new Set(["release", "releases", "feature", "features", "fix", "bugfix", "hotfix", "main", "master", "develop", "dev", "test"]);

/** The product a run audited, from its branch: caribbean/release/sprint-23 → caribbean, curacao/releases/x → curacao; "" when the branch does not say. */
export function productOf(meta: RunMetaLite): string {
  const branch = meta.android?.branch ?? meta.branch ?? meta.ios?.branch ?? "";
  const root = branch.includes("/") ? branch.split("/")[0].toLowerCase() : "";
  return GENERIC_BRANCH_ROOTS.has(root) ? "" : root;
}

/** Problems in this report that are not new: moved out of "new" by the logic check, still open from the previous report, or back from an older one. */
export function oldProblemsCount(trajectory: Trajectory): number {
  return trajectory.modules.reduce(
    (sum, module) => sum + (module.problems.seenBefore?.length ?? 0) + (module.problems.changed?.length ?? 0) + module.problems.stillOpen.length + module.problems.cameBack.length,
    0,
  );
}

export function computeTrajectory(current: Run, history: Run[], changedFiles: ChangedFiles, totalSections: number | null = null, workspace: string | null = null): Trajectory {
  const earlier = history
    .filter((run) => run.folder !== current.folder && !(current.meta.sessionId && run.meta.sessionId === current.meta.sessionId))
    // A new-code report covers one branch's changes only: comparing with it would read as fixes or new problems.
    .filter((run) => !isNewCodeRun(run.meta))
    // Only the same product: a Curaçao report filed under the Caribbean app is never a Caribbean baseline.
    .filter((run) => { const mine = productOf(current.meta); const theirs = productOf(run.meta); return !mine || !theirs || mine === theirs; })
    .sort((a, b) => a.meta.date.localeCompare(b.meta.date));
  const modules = current.summary.modules.map((module) => moduleTrend(module, current.meta, earlier, changedFiles));
  // Miscellaneous stays out of the headline percent; App-wide Security counts, since a security risk anywhere matters.
  const compared = modules.filter((module) => module.percent !== null);
  const sections = compared.filter((module) => !current.summary.modules.find((item) => item.key === module.key)?.miscellaneous);
  const gain = sections.reduce((sum, module) => sum + module.gain, 0);
  const loss = sections.reduce((sum, module) => sum + module.loss, 0);
  const denominator = sections.reduce((sum, module) => sum + Math.max(module.weightBefore, module.weightAfter, MIN_DENOMINATOR), 0);
  const firstCheck = compared.length === 0;
  const noCodeChange = !firstCheck && sections.every((module) => module.noCodeChange);
  const percent = firstCheck ? null : noCodeChange ? 0 : round1(Math.max(-100, Math.min(100, (100 * (gain - loss)) / Math.max(denominator, MIN_DENOMINATOR))));
  const healthModules = sections.filter((module) => module.key !== SECURITY_MODULE_KEY && module.scoreBefore !== null && module.scoreAfter !== null);
  const dates = compared.map((module) => module.baselineDate).filter((date): date is string => Boolean(date)).sort();
  const sum = (pick: (module: ModuleTrend) => number, list = sections) => list.reduce((total, module) => total + pick(module), 0);
  const meta = current.meta;
  for (const module of modules) module.history = healthHistoryOf(new Set([module.key]), [...earlier, current]);
  const baseRun = earlier.find((run) => run.meta.date === dates.at(-1));
  const files = (platform: "android" | "ios") =>
    noCodeChange ? 0 : baseRun ? (changedFiles(baseRun.meta[platform]?.commit, meta[platform]?.commit, platform)?.size ?? null) : null;
  const counts = new Map<string, { open: number; big: number }>();
  for (const module of current.summary.modules.filter((entry) => !entry.miscellaneous && scored(entry))) {
    for (const item of itemsOf(module)) {
      for (const file of item.files) {
        const entry = counts.get(file) ?? { open: 0, big: 0 };
        entry.open++;
        if (item.big) entry.big++;
        counts.set(file, entry);
      }
    }
  }
  const hotspots = [...counts.entries()]
    .map(([file, entry]) => ({ file, platform: platformOf(file), ...entry }))
    .sort((a, b) => b.big - a.big || b.open - a.open || a.file.localeCompare(b.file))
    .slice(0, 8);
  const mix: Record<string, { before: number; now: number }> = {};
  for (const module of compared) {
    for (const [type, value] of Object.entries(module.mix)) {
      const entry = (mix[type] ??= { before: 0, now: 0 });
      entry.before += value.before;
      entry.now += value.now;
    }
  }
  const rank: Record<string, number> = { Critical: 0, High: 1, Medium: 2, Low: 3, Info: 4 };
  const longestOpen = compared
    .flatMap((module) => module.problems.stillOpen)
    .filter((row) => row.checks > 1)
    .sort((a, b) => b.checks - a.checks || a.since.localeCompare(b.since) || (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9))
    .slice(0, 6);
  return {
    version: 1,
    app: meta.app ?? "",
    market: meta.market ?? meta.app ?? "",
    date: meta.date,
    scope: meta.scope,
    folder: current.folder,
    workspace: workspace || null,
    androidBranch: meta.android?.branch ?? meta.branch ?? null,
    iosBranch: meta.ios?.branch ?? meta.branch ?? null,
    reportUrl: meta.reportUrl ?? null,
    jiraKey: meta.jiraKey ?? null,
    jiraUrl: meta.jiraUrl ?? null,
    totalSections,
    comparedWith: dates.at(-1) ?? null,
    firstCheck,
    noCodeChange,
    percent,
    direction: percent === null ? null : noCodeChange ? "same" : directionOf(percent),
    healthBefore: mean(healthModules.map((module) => module.scoreBefore!)),
    healthAfter: firstCheck ? current.summary.score : mean(healthModules.map((module) => module.scoreAfter!)),
    newProblems: sum((module) => module.newProblems, compared),
    fixed: sum((module) => module.fixed, compared),
    cameBack: sum((module) => module.cameBack, compared),
    newSerious: sum((module) => module.newSerious, compared),
    bigOpen: firstCheck ? sum((module) => module.bigOpen, modules) : sum((module) => module.bigOpen, compared),
    bigOpenBefore: sum((module) => module.bigOpenBefore, compared),
    modules,
    codeChanges: { android: files("android"), ios: files("ios") },
    hotspots,
    mix,
    longestOpen,
    seenBefore: 0,
    changedProblems: 0,
    logicCheck: null,
    healthHistory: healthHistoryOf(
      new Set(current.summary.modules.filter((module) => !module.miscellaneous && module.key !== SECURITY_MODULE_KEY).map((module) => module.key)),
      [...earlier, current],
    ),
    wholeApp: meta.scope === "modules" ? wholeAppSince(current, earlier) : null,
  };
}

// ---- logic check: is a "new" problem really new?

/** Recomputes module and overall percent, and the counts, after problems moved between lists. */
function retotal(trajectory: Trajectory): void {
  for (const module of trajectory.modules) {
    if (module.percent === null || module.noCodeChange) continue;
    module.loss = round1(Math.max(0, module.loss));
    module.percent = percentOf(module.gain, module.loss, module.weightBefore, module.weightAfter);
    module.direction = directionOf(module.percent);
  }
  const compared = trajectory.modules.filter((module) => module.percent !== null);
  const sections = compared.filter((module) => module.key !== "miscellaneous");
  if (!trajectory.firstCheck && !trajectory.noCodeChange) {
    const gain = sections.reduce((sum, module) => sum + module.gain, 0);
    const loss = sections.reduce((sum, module) => sum + module.loss, 0);
    const denominator = sections.reduce((sum, module) => sum + Math.max(module.weightBefore, module.weightAfter, MIN_DENOMINATOR), 0);
    trajectory.percent = round1(Math.max(-100, Math.min(100, (100 * (gain - loss)) / Math.max(denominator, MIN_DENOMINATOR))));
    trajectory.direction = directionOf(trajectory.percent);
  }
  trajectory.newProblems = compared.reduce((sum, module) => sum + module.newProblems, 0);
  trajectory.newSerious = compared.reduce((sum, module) => sum + module.newSerious, 0);
  trajectory.seenBefore = trajectory.modules.reduce((sum, module) => sum + module.problems.seenBefore.length, 0);
  trajectory.changedProblems = trajectory.modules.reduce((sum, module) => sum + module.problems.changed.length, 0);
}

/**
 * Checks every "new" problem by its logic against the earlier reports of the same
 * product (any section, any type). "existed" leaves the new list (and its score
 * impact is taken back), "changed" moves to its own list; unanswered items stay new.
 */
/** "<report> · <section> <id>" (a logic-check ref) as an EarlierRef; IDs are BL-/SEC-/UI- numbers or a backticked endpoint. */
export function earlierRefOf(ref: string | null | undefined): EarlierRef | undefined {
  const match = /^(.+?) · (.+?) ((?:BL|SEC|UI)-\d+[a-z]*|`.*)$/.exec(ref ?? "");
  return match ? { folder: match[1], section: match[2], id: match[3] } : undefined;
}

export async function refineWithLogic(
  trajectory: Trajectory,
  currentMarkdown: string,
  earlier: { report: string; markdown: string }[],
  judge: JudgeFn = claudeJudge(),
): Promise<Trajectory> {
  // Trajectories saved before the logic check existed have no seenBefore / changed lists.
  for (const module of trajectory.modules) {
    module.problems.seenBefore ??= [];
    module.problems.changed ??= [];
  }
  const added = trajectory.modules.flatMap((module) => module.problems.added.map((row) => ({ module, row })));
  if (added.length === 0 || earlier.length === 0) {
    trajectory.logicCheck = { status: "skipped", judged: 0, of: added.length, note: added.length ? "no earlier report of this product to compare with" : "no new problems" };
    return trajectory;
  }
  const nowRows = reportRows(currentMarkdown);
  const earlierRows: EarlierRow[] = earlier.flatMap((report) => reportRows(report.markdown).map((row) => ({ ...row, report: report.report })));
  const items: JudgeItem[] = [];
  const target = new Map<string, { module: ModuleTrend; row: ProblemRow }>();
  let unmatchedEarlier = 0;
  const seenKeys = new Map<string, number>();
  for (const { module, row } of added) {
    const nowRow = nowRows.find((candidate) => candidate.section === module.label && candidate.id === row.id);
    if (!nowRow) continue;
    const candidates = shortlist(nowRow, earlierRows);
    if (candidates.length === 0) {
      unmatchedEarlier++; // nothing earlier touches its files or code: new without asking
      continue;
    }
    const base = `${module.label} ${row.id}`;
    const count = (seenKeys.get(base) ?? 0) + 1;
    seenKeys.set(base, count);
    const key = count > 1 ? `${base} #${count}` : base;
    items.push({ key, severity: row.severity, type: row.kind, now: nowRow.text.length > 1400 ? `${nowRow.text.slice(0, 1400)} …` : nowRow.text, candidates });
    target.set(key, { module, row });
  }
  let answers = new Map<string, Judgement>();
  try {
    answers = items.length ? await judge(items) : answers;
  } catch (error) {
    trajectory.logicCheck = { status: "failed", judged: 0, of: added.length, note: String((error as Error)?.message ?? error).slice(0, 200) };
    return trajectory;
  }
  for (const [key, answer] of answers) {
    const hit = target.get(key);
    if (!hit || answer.verdict === "new") continue;
    const { module, row } = hit;
    const index = module.problems.added.indexOf(row);
    if (index < 0) continue;
    module.problems.added.splice(index, 1);
    module.newProblems = Math.max(0, module.newProblems - 1);
    const earlier = answer.verdict === "existed" ? earlierRefOf(answer.previous) : undefined;
    const judged = { ...row, ...(earlier ? { earlier } : {}), previous: answer.previous, logicNow: answer.logicNow, reason: answer.reason };
    if (answer.verdict === "existed") {
      module.loss -= row.loss ?? 0;
      if (row.serious) module.newSerious = Math.max(0, module.newSerious - 1);
      module.problems.seenBefore.push(judged);
    } else {
      module.problems.changed.push(judged);
    }
  }
  retotal(trajectory);
  const judgedCount = answers.size + unmatchedEarlier;
  trajectory.logicCheck = {
    status: answers.size === items.length ? "done" : answers.size > 0 ? "partial" : "failed",
    judged: judgedCount,
    of: added.length,
    note: `${answers.size} checked by logic against ${earlier.map((report) => report.report).join(", ")}; ${unmatchedEarlier} had no earlier finding on the same files or code`,
  };
  return trajectory;
}

/**
 * The logic check's answers from an earlier trajectory of this same run, as a judge: the trend
 * can be computed again (after old problems take their earlier rows) without asking the model
 * again. Keys are "<section> <id>"; row IDs do not change when an old problem is reworded.
 */
export function replayJudge(previous: Trajectory): JudgeFn {
  const answers = new Map<string, Judgement>();
  for (const module of previous.modules) {
    const judged = [
      ...((module.problems.seenBefore ?? []) as (ProblemRow & Partial<Judgement>)[]).map((row) => ({ row, verdict: "existed" as const })),
      ...((module.problems.changed ?? []) as (ProblemRow & Partial<Judgement>)[]).map((row) => ({ row, verdict: "changed" as const })),
    ];
    for (const { row, verdict } of judged) {
      const key = `${row.section} ${row.id}`;
      answers.set(key, { key, verdict, previous: row.previous ?? null, logicNow: row.logicNow ?? "", reason: row.reason ?? "" });
    }
  }
  return async (items) => new Map(items.filter((item) => answers.has(item.key)).map((item) => [item.key, answers.get(item.key)!]));
}

// ---- I/O

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function readRun(dir: string): Run | null {
  const summary = readJson<ReportSummary>(path.join(dir, "summary.json"));
  const meta = readJson<RunMetaLite>(path.join(dir, "run.json"));
  if (!summary || !meta || !meta.date) return null;
  return { folder: meta.folder ?? path.basename(dir), meta, summary };
}

export function readHistory(appDir: string): Run[] {
  if (!existsSync(appDir)) return [];
  return readdirSync(appDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readRun(path.join(appDir, entry.name)))
    .filter((run): run is Run => run !== null);
}

/** `git diff --name-only` between two commits in a repo, fetching the older one if needed; null when it cannot be read. */
export function gitChangedFiles(repos: { android?: string; ios?: string }): ChangedFiles {
  const cache = new Map<string, Set<string> | null>();
  return (from, to, platform) => {
    const repo = repos[platform];
    if (!repo || !from || !to) return null;
    const key = `${platform}|${from}|${to}`;
    if (cache.has(key)) return cache.get(key)!;
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
    let result: Set<string> | null = null;
    for (const commit of [from, to]) {
      try {
        git("cat-file", "-e", `${commit}^{commit}`);
      } catch {
        try {
          git("fetch", "--quiet", "--no-tags", "origin", commit);
        } catch {
          /* unreachable commit: changed files stay unknown */
        }
      }
    }
    try {
      result = new Set(git("diff", "--name-only", from, to).split("\n").map((line) => line.trim()).filter(Boolean));
    } catch {
      result = null;
    }
    cache.set(key, result);
    return result;
  };
}

function totalSectionsFrom(indexFile: string | undefined, history: Run[]): number | null {
  if (indexFile) {
    const index = readJson<{ common?: unknown[] }>(indexFile);
    if (index?.common) return index.common.length;
  }
  const full = [...history].reverse().find((run) => run.meta.scope === "project");
  return full ? full.summary.modules.filter((module) => !module.miscellaneous && module.key !== SECURITY_MODULE_KEY).length : null;
}

export async function main(argv: string[]): Promise<number> {
  const arg = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const currentDir = arg("--current");
  const historyDir = arg("--history");
  if (!currentDir || !historyDir) {
    console.error("usage: trajectory.ts --current <run dir> --history <reports/<app> dir> [--android-repo p] [--ios-repo p] [--modules-index f] [--out f]");
    return 2;
  }
  const current = readRun(currentDir);
  if (!current) {
    console.error(`trajectory: ${currentDir} has no summary.json + run.json`);
    return 1;
  }
  const history = readHistory(historyDir);
  const changed = gitChangedFiles({ android: arg("--android-repo"), ios: arg("--ios-repo") });
  const trajectory = computeTrajectory(current, history, changed, totalSectionsFrom(arg("--modules-index"), history), arg("--workspace") ?? null);
  // Logic check of every "new" problem against the latest earlier reports of the same product.
  // --replay-logic <trajectory.json>: reuse that run's answers instead of asking the model again.
  const replayFile = arg("--replay-logic");
  const replayed = replayFile ? readJson<Trajectory>(replayFile) : null;
  if (replayed || !/^(off|0|false|no)$/i.test(process.env.MIRROR_AI_TREND_LOGIC ?? "")) {
    const currentMd = path.join(currentDir, "parity-report.md");
    const mine = productOf(current.meta);
    const earlier = existsSync(historyDir)
      ? readdirSync(historyDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ dir: path.join(historyDir, entry.name), run: readRun(path.join(historyDir, entry.name)) }))
          .filter((item): item is { dir: string; run: Run } => !!item.run)
          .filter(({ run }) => run.meta.date < current.meta.date && run.folder !== current.folder && !(current.meta.sessionId && run.meta.sessionId === current.meta.sessionId))
          .filter(({ run }) => { const theirs = productOf(run.meta); return !mine || !theirs || mine === theirs; })
          .filter(({ dir }) => existsSync(path.join(dir, "parity-report.md")))
          .sort((a, b) => b.run.meta.date.localeCompare(a.run.meta.date))
          .slice(0, Number(process.env.MIRROR_AI_JUDGE_REPORTS || 6))
          .map(({ dir, run }) => ({ report: run.folder, markdown: readFileSync(path.join(dir, "parity-report.md"), "utf8") }))
      : [];
    if (existsSync(currentMd)) await refineWithLogic(trajectory, readFileSync(currentMd, "utf8"), earlier, replayed ? replayJudge(replayed) : claudeJudge());
    else trajectory.logicCheck = { status: "skipped", judged: 0, of: trajectory.newProblems, note: "parity-report.md not found beside summary.json" };
    console.error(`trajectory: logic check ${trajectory.logicCheck?.status}: ${trajectory.logicCheck?.note}`);
  }
  const json = JSON.stringify(trajectory, null, 2) + "\n";
  const out = arg("--out");
  if (out) writeFileSync(out, json);
  else process.stdout.write(json);
  console.error(
    `trajectory: ${trajectory.firstCheck ? "first check" : `${trajectory.direction} ${trajectory.percent}%`} · new ${trajectory.newProblems} · fixed ${trajectory.fixed} · came back ${trajectory.cameBack} · seen before ${trajectory.seenBefore} · changed ${trajectory.changedProblems} · serious security ${trajectory.newSerious}`,
  );
  return 0;
}

// realpath: /tmp and other symlinked paths still count as running this file directly.
const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (import.meta.url === entry) process.exitCode = await main(process.argv.slice(2));
