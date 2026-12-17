/**
 * Trajectory: did the app get better or worse since the last check?
 *
 * Compares one run's summary.json with earlier runs of the same app (each
 * module against the latest earlier run where that module was audited) and
 * classifies every finding as fixed, new, came back, or still open. Each
 * problem weighs its severity (trend-weights.json; default High 5, Medium 3, Low 1):
 *
 *   trend score = fixed impact - new impact
 *
 * Only problems new since the last report and problems fixed count. Old problems
 * (still open, or back from an older report) do not count, whatever their severity.
 * Positive is GAIN, negative is LOSS, zero is STABLE; a section with nothing to
 * compare is NOT_ASSESSED. Every section counts in the total, Miscellaneous too.
 *
 *   node --experimental-strip-types src/trajectory.ts --current <run dir> --history <reports/<app> dir>
 *     [--android-repo <path>] [--ios-repo <path>] [--modules-index <file>] [--out trajectory.json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeJudge, reportRows, shortlist, type EarlierRow, type JudgeFn, type JudgeItem, type Judgement } from "./logic-judge.ts";
import { CONFIDENCE_FACTOR, type Confidence, type ModuleSummary, type ReportSummary, type SecuritySeverity } from "./report-summary.ts";

export type TrendResult = "GAIN" | "LOSS" | "STABLE" | "NOT_ASSESSED";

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
  /** Set on a sprint-difference audit, which only looks at the code changed between two branches. */
  diff?: unknown;
}

/** A sprint-difference audit (only changed code) or a whole audit: the two are never compared with each other. */
export const isDiffRun = (run: Run): boolean => !!run.meta.diff || /-DIFF-/.test(run.folder);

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

/**
 * Pairs decided outside the matcher (e.g. by a model reading both reports), for one section.
 * Rows are named "<id>|<area>". Every decided row is settled by these pairs alone: a decided
 * new row with no pair is new, a decided old row with no pair is gone. Other rows match as usual.
 */
export interface PairOverride {
  pairs: [old: string, now: string][];
  oldRows: string[];
  nowRows: string[];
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
  /** The health scores with every problem the code checks found counted: what the audits missed is taken off. */
  checkedScoreBefore?: number | null;
  checkedScoreAfter?: number | null;
  /** Severity-weighted impact of the problems open in the baseline report and now. */
  previousOpenImpact: number;
  currentOpenImpact: number;
  /** Weighted impact of new problems (not the ones that came back: those are old). */
  newImpact: number;
  /** Weighted impact of fixed problems. */
  resolvedImpact: number;
  /** Sum of (old weight - new weight) over still-open problems whose severity changed (for reference, not in the score). */
  severityChangeImpact: number;
  /** resolvedImpact - newImpact; null when there is nothing to compare. */
  trendScore: number | null;
  result: TrendResult;
  direction: "better" | "worse" | "same" | null;
  /** Still-open problems with the same severity as before. */
  unchanged: number;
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
    /** Still open, severity changed (also in stillOpen). */
    severityChanged: SeverityRow[];
    /** First reported now, but already in the earlier code (old, not scored). */
    existedBefore?: ProblemRow[];
    /** Missing from the new report but not shown fixed in the new code (old, not scored). */
    notFixed?: ProblemRow[];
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
  /** Its severity in the baseline report, when the logic check paired it with a row there. */
  severityBefore?: string;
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
  /** What the problem takes off the audit's health score (0 for security, which the score leaves out). */
  auditWeight?: number;
  /** For a problem first reported now: whether the earlier code already had it. */
  newCheck?: NewCheck;
  serious: boolean;
  /** The earlier finding this is the same problem as (still open, came back, or seen before by the logic check). */
  earlier?: EarlierRef;
  /** What this problem added to the module's new impact (new problems only), so a later reclassification can take it back. */
  impact?: number;
  /** For a problem missing from the new report: whether the new code shows it fixed. */
  fixCheck?: FixCheck;
}

/** Whether a problem first reported now was already in the earlier code. Only "introduced" or "cant_tell" count as new. */
export interface NewCheck {
  verdict: "existed" | "introduced" | "cant_tell" | "code_unchanged";
  reason: string;
  evidence?: string;
}

/** Whether a problem missing from the new report is really fixed in the new code. Only "fixed" counts as fixed. */
export interface FixCheck {
  verdict: "fixed" | "still_there" | "cant_tell" | "code_unchanged";
  reason: string;
  /** file:line references in the new code. */
  evidence?: string;
}

/** A still-open problem whose severity changed since the baseline report. */
export interface SeverityRow extends ProblemRow {
  severityBefore: string;
  /** Old weight - new weight: positive when it got less serious. */
  impact: number;
}

/** A problem still open now, with how long it has been open. */
export interface OpenRow extends ProblemRow {
  /** Date of the first check that found it. */
  since: string;
  /** How many checks have found it, this one included. */
  checks: number;
  /** Its severity in the baseline report. */
  severityBefore?: string;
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
  /** Sum of the sections' trend scores (Miscellaneous left out); null on a first check. */
  trendScore: number | null;
  result: TrendResult;
  direction: "better" | "worse" | "same" | null;
  previousOpenImpact: number;
  currentOpenImpact: number;
  newImpact: number;
  resolvedImpact: number;
  severityChangeImpact: number;
  severityChanged: number;
  healthBefore: number | null;
  healthAfter: number | null;
  /** The sections the health means are taken over. */
  healthSections?: string[];
  /** Mean code-checked health (see ModuleTrend.checkedScoreBefore), when the code checks ran. */
  checkedHealthBefore?: number | null;
  checkedHealthAfter?: number | null;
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
  /** The code check of problems first reported now: how many the earlier code already had. */
  newCheck?: { checked: number; introduced: number; existed: number; cantTell: number; codeUnchanged: number; note: string } | null;
  /** The code check of problems missing from the new report: how many were really fixed. */
  fixCheck?: { checked: number; fixed: number; stillThere: number; cantTell: number; codeUnchanged: number; note: string } | null;
  /** How the logic check went: done / skipped / failed, how many it judged. */
  logicCheck: { status: "done" | "partial" | "skipped" | "failed"; judged: number; of: number; note: string } | null;
  /** Health of the sections checked in this run, in every run that audited them (oldest first, one point per day). */
  healthHistory: { date: string; folder: string; score: number }[];
  /** Module runs only: the whole app now (latest result per section) against the last full check. */
  wholeApp: { trendScore: number; direction: "better" | "worse" | "same"; since: string; notRechecked: number } | null;
}

/** Severity weights for the trend score, from trend-weights.json (or the file in MIRROR_AI_TREND_WEIGHTS). */
const DEFAULT_SEVERITY_WEIGHTS: Record<string, number> = { critical: 5, high: 5, medium: 3, low: 1, info: 0 };
function loadSeverityWeights(): Record<string, number> {
  const file = process.env.MIRROR_AI_TREND_WEIGHTS || fileURLToPath(new URL("../trend-weights.json", import.meta.url));
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as { severityWeights?: Record<string, number> };
    const weights = { ...DEFAULT_SEVERITY_WEIGHTS };
    for (const [key, value] of Object.entries(config.severityWeights ?? {})) if (typeof value === "number") weights[key.toLowerCase()] = value;
    return weights;
  } catch {
    return { ...DEFAULT_SEVERITY_WEIGHTS };
  }
}
export const SEVERITY_WEIGHTS = loadSeverityWeights();
/** A problem's weight in the trend score: its severity's configured weight. */
export const severityWeight = (severity: string) => SEVERITY_WEIGHTS[severity.toLowerCase()] ?? 0;
const SECURITY_WEIGHT: Record<SecuritySeverity, number> = { Critical: 15, High: 10, Medium: 4, Low: 1, Info: 0 };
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

const rowName = (item: Item) => `${item.id}|${item.area}`;

/** matchItems, with the decided rows of an override settled by its pairs first. */
function matchWithOverride(before: Item[], after: Item[], override?: PairOverride): { pairs: [Item, Item][]; added: Item[]; removed: Item[] } {
  if (!override) return matchItems(before, after);
  const oldSet = new Set(override.oldRows);
  const nowSet = new Set(override.nowRows);
  const pairs: [Item, Item][] = [];
  const usedOld = new Set<Item>();
  const usedNow = new Set<Item>();
  for (const [oldName, nowName] of override.pairs) {
    const o = before.find((item) => !usedOld.has(item) && rowName(item) === oldName);
    const n = after.find((item) => !usedNow.has(item) && rowName(item) === nowName);
    if (!o || !n) continue;
    usedOld.add(o);
    usedNow.add(n);
    pairs.push([o, n]);
  }
  const decidedOld = before.filter((item) => oldSet.has(rowName(item)) && !usedOld.has(item));
  const decidedNow = after.filter((item) => nowSet.has(rowName(item)) && !usedNow.has(item));
  const rest = matchItems(
    before.filter((item) => !usedOld.has(item) && !oldSet.has(rowName(item))),
    after.filter((item) => !usedNow.has(item) && !nowSet.has(rowName(item))),
  );
  return { pairs: [...pairs, ...rest.pairs], added: [...decidedNow, ...rest.added], removed: [...decidedOld, ...rest.removed] };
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

/** Positive trend score is better, negative is worse, zero is the same. */
export function directionOf(score: number): "better" | "worse" | "same" {
  return score > 0 ? "better" : score < 0 ? "worse" : "same";
}

export function resultOf(score: number | null): TrendResult {
  return score === null ? "NOT_ASSESSED" : score > 0 ? "GAIN" : score < 0 ? "LOSS" : "STABLE";
}

const impactOf = (items: { severity: string }[]) => items.reduce((sum, item) => sum + severityWeight(item.severity), 0);

/** The module's trend score from its impacts, with result and direction. */
function scoreModule(module: ModuleTrend): void {
  if (module.firstCheck || module.failed) return;
  module.trendScore = module.resolvedImpact - module.newImpact;
  module.result = resultOf(module.trendScore);
  module.direction = directionOf(module.trendScore);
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
export function moduleTrend(current: ModuleSummary, meta: RunMetaLite, history: Run[], changedFiles: ChangedFiles, override?: PairOverride): ModuleTrend {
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
    previousOpenImpact: 0,
    currentOpenImpact: impactOf(after),
    newImpact: 0,
    resolvedImpact: 0,
    severityChangeImpact: 0,
    trendScore: null,
    result: "NOT_ASSESSED",
    direction: null,
    unchanged: 0,
    newProblems: 0,
    fixed: 0,
    cameBack: 0,
    newSerious: 0,
    bigOpen,
    bigOpenBefore: 0,
    problems: { added: [], fixed: [], cameBack: [], stillOpen: [], severityChanged: [], seenBefore: [], changed: [] },
    mix: mixOf([], after),
    history: [],
  };
  if (!base || !scored(current)) return empty;

  const before = itemsOf(base.module);
  const noCodeChange = sameCommits(base.run.meta, meta);
  const older = olderItems(current.key, history, base.run.meta.date);
  const { pairs, added, removed } = matchWithOverride(before, after, override);

  const module: ModuleTrend = { ...empty, noCodeChange, previousOpenImpact: impactOf(before), bigOpenBefore: before.filter((item) => item.big).length, mix: mixOf(before, after) };
  const problems = module.problems;
  const row = (item: Item): ProblemRow => ({ section: current.label, id: item.id, severity: item.severity, kind: item.kind, area: item.area, files: item.files, serious: item.serious, auditWeight: item.kind === "security" ? 0 : item.weight });
  // Still open: no impact unless the severity changed (old weight - new weight).
  for (const [old, now] of pairs) {
    const open: OpenRow = {
      // Same problem: it keeps the earlier report's heading (the row ID and severity are as found now).
      ...row(now),
      area: old.area.endsWith(old.id) ? `${old.area.slice(0, -old.id.length).trim()} ${now.id}`.trim() : old.area,
      earlier: { folder: base.run.folder, section: base.module.label, id: old.id, ...(base.run.meta.sessionId ? { session: base.run.meta.sessionId } : {}) },
      ...openSince(now, current.key, history, meta.date),
      severityBefore: old.severity,
    };
    problems.stillOpen.push(open);
    const impact = severityWeight(old.severity) - severityWeight(now.severity);
    if (impact !== 0) {
      module.severityChangeImpact += impact;
      problems.severityChanged.push({ ...open, severityBefore: old.severity, impact });
    } else module.unchanged++;
  }
  // In the baseline report, gone now: resolved.
  for (const item of removed) {
    module.resolvedImpact += severityWeight(item.severity);
    module.fixed++;
    problems.fixed.push(row(item));
  }
  // Not in the baseline report: new, or old when an older report had it (came back; not scored).
  for (const item of added) {
    const backFrom = older.find((old) => sameFinding(old, item));
    if (backFrom) {
      module.cameBack++;
      problems.cameBack.push({ ...row(item), earlier: backFrom.from });
      continue;
    }
    const impact = severityWeight(item.severity);
    module.newImpact += impact;
    module.newProblems++;
    problems.added.push({ ...row(item), impact });
    if (item.serious) module.newSerious++;
  }
  scoreModule(module);
  return module;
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
  let trendScore = 0;
  let compared = 0;
  for (const old of full.summary.modules.filter(scored)) {
    const now = latest.get(old.key);
    if (!now) continue;
    compared++;
    const { added, removed } = matchItems(itemsOf(old), itemsOf(now));
    trendScore += impactOf(removed) - impactOf(added);
  }
  if (compared === 0) return null;
  const checked = new Set(current.summary.modules.filter(scored).map((module) => module.key));
  const notRechecked = full.summary.modules.filter((module) => scored(module) && !checked.has(module.key) && !module.miscellaneous && module.key !== SECURITY_MODULE_KEY).length;
  return { trendScore, direction: directionOf(trendScore), since: full.meta.date, notRechecked };
}

const GENERIC_BRANCH_ROOTS = new Set(["release", "releases", "feature", "features", "fix", "bugfix", "hotfix", "main", "master", "develop", "dev", "test"]);

/** The product a run audited, from its branch: caribbean/release/sprint-23 → caribbean, curacao/releases/x → curacao; "" when the branch does not say. */
export function productOf(meta: RunMetaLite): string {
  const branch = meta.android?.branch ?? meta.branch ?? meta.ios?.branch ?? "";
  const root = branch.includes("/") ? branch.split("/")[0].toLowerCase() : "";
  return GENERIC_BRANCH_ROOTS.has(root) ? "" : root;
}

/** Problems in this report that are not new: still open from the previous report (matched directly or by the logic check), or back from an older one. */
export function oldProblemsCount(trajectory: Trajectory): number {
  return trajectory.modules.reduce(
    (sum, module) => sum + (module.problems.seenBefore?.length ?? 0) + module.problems.stillOpen.length + module.problems.cameBack.length + (module.problems.notFixed?.length ?? 0) + (module.problems.existedBefore?.length ?? 0),
    0,
  );
}

export function computeTrajectory(current: Run, history: Run[], changedFiles: ChangedFiles, totalSections: number | null = null, workspace: string | null = null, overrides: Map<string, PairOverride> = new Map()): Trajectory {
  const earlier = history
    .filter((run) => run.folder !== current.folder && !(current.meta.sessionId && run.meta.sessionId === current.meta.sessionId))
    // Only checks before this one: a rebuilt older report must not show later checks.
    .filter((run) => run.meta.date < current.meta.date)
    // Only the same product: a Curaçao report filed under the Caribbean app is never a Caribbean baseline.
    .filter((run) => { const mine = productOf(current.meta); const theirs = productOf(run.meta); return !mine || !theirs || mine === theirs; })
    // A sprint-difference audit only covers changed code, so it is never the baseline of a whole audit (or the reverse).
    .filter((run) => isDiffRun(run) === isDiffRun(current))
    .sort((a, b) => a.meta.date.localeCompare(b.meta.date));
  const modules = current.summary.modules.map((module) => moduleTrend(module, current.meta, earlier, changedFiles, overrides.get(module.key)));
  // Every compared section counts in the headline score (totals in retotal), Miscellaneous and App-wide Security too.
  const compared = modules.filter((module) => module.trendScore !== null);
  const sections = compared.filter((module) => !current.summary.modules.find((item) => item.key === module.key)?.miscellaneous);
  const firstCheck = compared.length === 0;
  const noCodeChange = !firstCheck && sections.every((module) => module.noCodeChange);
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
  const trajectory: Trajectory = {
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
    trendScore: null,
    result: "NOT_ASSESSED",
    direction: null,
    previousOpenImpact: 0,
    currentOpenImpact: 0,
    newImpact: 0,
    resolvedImpact: 0,
    severityChangeImpact: 0,
    severityChanged: 0,
    healthSections: healthModules.map((module) => module.key),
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
  retotal(trajectory);
  return trajectory;
}

// ---- logic check: is a "new" problem really new?

/** Recomputes every module's trend score and the overall totals and counts, after problems moved between lists. */
function retotal(trajectory: Trajectory): void {
  for (const module of trajectory.modules) scoreModule(module);
  const compared = trajectory.modules.filter((module) => module.trendScore !== null);
  const sections = compared; // every section counts, Miscellaneous too
  const sum = (pick: (module: ModuleTrend) => number, list = sections) => list.reduce((total, module) => total + pick(module), 0);
  trajectory.previousOpenImpact = sum((module) => module.previousOpenImpact);
  trajectory.currentOpenImpact = sum((module) => module.currentOpenImpact);
  trajectory.newImpact = sum((module) => module.newImpact);
  trajectory.resolvedImpact = sum((module) => module.resolvedImpact);
  trajectory.severityChangeImpact = sum((module) => module.severityChangeImpact);
  trajectory.severityChanged = sum((module) => module.problems.severityChanged.length, compared);
  trajectory.trendScore = trajectory.firstCheck ? null : sum((module) => module.trendScore ?? 0);
  trajectory.result = resultOf(trajectory.trendScore);
  trajectory.direction = trajectory.trendScore === null ? null : directionOf(trajectory.trendScore);
  trajectory.newProblems = sum((module) => module.newProblems + (module.problems.changed?.length ?? 0), compared);
  trajectory.fixed = sum((module) => module.fixed, compared);
  trajectory.cameBack = sum((module) => module.cameBack, compared);
  trajectory.newSerious = sum((module) => module.newSerious, compared);
  trajectory.seenBefore = trajectory.modules.reduce((total, module) => total + (module.problems.seenBefore?.length ?? 0), 0);
  trajectory.changedProblems = trajectory.modules.reduce((total, module) => total + (module.problems.changed?.length ?? 0), 0);
}

/**
 * Checks every "new" problem by its logic against the earlier reports of the same
 * product (any section, any type). "existed" leaves the new list (and its score
 * impact is taken back), "changed" moves to its own list; unanswered items stay new.
 */
/**
 * Keeps as new only the problems the earlier code did not have. A problem first reported now
 * (new, changed, or matched to a report older than the baseline) that the earlier code already
 * had moves to existedBefore (old, not scored); one the earlier code did not have, or that
 * cannot be told, counts as new. Verdicts are keyed "<section label> <row id>|<area>".
 */
export function applyNewCheck(trajectory: Trajectory, verdicts: Map<string, NewCheck>, note = ""): Trajectory {
  const counts = { checked: 0, introduced: 0, existed: 0, cantTell: 0, codeUnchanged: 0 };
  for (const module of trajectory.modules) {
    const p = module.problems;
    const keepNew: ProblemRow[] = [];
    const keepChanged: JudgedRow[] = [];
    const keepBack: ProblemRow[] = [];
    const lists: [string, ProblemRow[]][] = [["added", p.added], ["changed", p.changed ?? []], ["cameBack", p.cameBack]];
    for (const [list, rows] of lists) {
      for (const row of rows) {
        const check = verdicts.get(`${module.label} ${row.id}|${row.area}`);
        if (!check) {
          (list === "added" ? keepNew : list === "changed" ? keepChanged : keepBack).push(row as JudgedRow);
          continue;
        }
        counts.checked++;
        const existed = check.verdict === "existed" || check.verdict === "code_unchanged";
        if (check.verdict === "introduced") counts.introduced++;
        else if (check.verdict === "existed") counts.existed++;
        else if (check.verdict === "code_unchanged") counts.codeUnchanged++;
        else counts.cantTell++;
        const tagged = { ...row, newCheck: check };
        const weight = severityWeight(row.severity);
        if (existed) {
          (p.existedBefore ??= []).push(tagged);
          if (list !== "cameBack") {
            module.newImpact -= weight;
            if (row.serious) module.newSerious--;
          } else module.cameBack--;
          continue;
        }
        if (list === "cameBack") {
          // Not in the baseline report and not in the earlier code: new after all.
          module.newImpact += weight;
          module.cameBack--;
          if (row.serious) module.newSerious++;
          keepNew.push(tagged);
        } else (list === "added" ? keepNew : keepChanged).push(tagged as JudgedRow);
      }
    }
    p.added = keepNew;
    module.newProblems = keepNew.length;
    if (p.changed) p.changed = keepChanged;
    p.cameBack = keepBack;
  }
  trajectory.newCheck = { ...counts, note };
  retotal(trajectory);
  return trajectory;
}

/**
 * The health scores with what the code checks found. The earlier score loses the problems its audit
 * missed (first reported now, but already in the earlier code). The current score is the earlier one
 * plus the points of real fixes, minus the points of real new problems, so problems dropped from the
 * report without a fix, and problems still open but rated differently, do not move it.
 */
export function checkedHealth(trajectory: Trajectory): Trajectory {
  const missed = (rows: ProblemRow[] | undefined) => (rows ?? []).reduce((sum, row) => sum + (row.auditWeight ?? 0), 0);
  for (const module of trajectory.modules) {
    if (module.scoreBefore !== null) module.checkedScoreBefore = round1(Math.max(0, module.scoreBefore - missed(module.problems.existedBefore)));
    // Moves only by real fixes and real new problems: re-rating a problem still open does not count, as in the trend.
    if (module.scoreAfter !== null && module.checkedScoreBefore != null)
      module.checkedScoreAfter = round1(Math.min(100, Math.max(0, module.checkedScoreBefore + missed(module.problems.fixed) - missed([...module.problems.added, ...(module.problems.changed ?? [])]))));
  }
  const keys = new Set(trajectory.healthSections ?? []);
  const scored = trajectory.modules.filter((module) => keys.has(module.key) && module.checkedScoreBefore != null && module.checkedScoreAfter != null);
    trajectory.checkedHealthBefore = mean(scored.map((module) => module.checkedScoreBefore!));
  trajectory.checkedHealthAfter = mean(scored.map((module) => module.checkedScoreAfter!));
  // The charts show the code-checked scores on the two runs that were checked.
  const patched = new Set<string>();
  for (const module of trajectory.modules) {
    const last = module.history.at(-1);
    const base = module.history.find((point) => point.folder === module.baselineFolder);
    if (base && module.checkedScoreBefore != null) (base.score = Math.round(module.checkedScoreBefore), patched.add(base.folder));
    if (last && module.checkedScoreAfter != null && last !== base) (last.score = Math.round(module.checkedScoreAfter), patched.add(last.folder));
  }
  for (const point of trajectory.healthHistory) {
    if (!patched.has(point.folder)) continue;
    const scores = trajectory.modules.filter((module) => keys.has(module.key)).map((module) => module.history.find((p) => p.folder === point.folder)?.score).filter((v): v is number => v != null);
    if (scores.length) point.score = Math.round(scores.reduce((a, b) => a + b, 0) / scores.length);
  }
  return trajectory;
}

/**
 * Keeps in "fixed" only the problems the new code shows fixed; the rest move to notFixed
 * (old, not scored) with the verdict. Verdicts are keyed "<section label> <row id>|<area>" (or
 * "<section label> <row id>"); a row without one was not checked and counts as "can't tell".
 * Sections outside `onlyModules`, when given, are left as they are.
 */
export function applyFixCheck(trajectory: Trajectory, verdicts: Map<string, FixCheck>, note = "", onlyModules?: Set<string>): Trajectory {
  const counts = { checked: 0, fixed: 0, stillThere: 0, cantTell: 0, codeUnchanged: 0 };
  for (const module of trajectory.modules) {
    if (onlyModules && !onlyModules.has(module.key)) continue;
    const kept: ProblemRow[] = [];
    for (const row of module.problems.fixed) {
      const check = verdicts.get(`${module.label} ${row.id}|${row.area}`) ?? verdicts.get(`${module.label} ${row.id}`) ?? { verdict: "cant_tell" as const, reason: "Not checked against the new code." };
      counts.checked++;
      if (check.verdict === "fixed") {
        counts.fixed++;
        kept.push({ ...row, fixCheck: check });
        continue;
      }
      if (check.verdict === "still_there") counts.stillThere++;
      else if (check.verdict === "code_unchanged") counts.codeUnchanged++;
      else counts.cantTell++;
      (module.problems.notFixed ??= []).push({ ...row, fixCheck: check });
      module.resolvedImpact -= severityWeight(row.severity);
    }
    module.problems.fixed = kept;
    module.fixed = kept.length;
  }
  trajectory.fixCheck = { ...counts, note };
  retotal(trajectory);
  return trajectory;
}

/** The fixed row an earlier ref points at: a row of the baseline report that is not in this one. */
function fixedRowOf(trajectory: Trajectory, earlier: EarlierRef): { module: ModuleTrend; row: ProblemRow; index: number } | null {
  for (const module of trajectory.modules) {
    if (module.baselineFolder !== earlier.folder) continue;
    const index = module.problems.fixed.findIndex((row) => row.id === earlier.id && row.section === earlier.section);
    if (index >= 0) return { module, row: module.problems.fixed[index], index };
  }
  return null;
}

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
  // New rows, and came-back rows (the text matcher may have missed that the baseline report had them under other wording).
  const added = trajectory.modules.flatMap((module) => [
    ...module.problems.added.map((row) => ({ module, row, list: "added" as const })),
    ...module.problems.cameBack.map((row) => ({ module, row, list: "cameBack" as const })),
  ]);
  if (added.length === 0 || earlier.length === 0) {
    trajectory.logicCheck = { status: "skipped", judged: 0, of: added.length, note: added.length ? "no earlier report of this product to compare with" : "no new problems" };
    return trajectory;
  }
  const nowRows = reportRows(currentMarkdown);
  const earlierRows: EarlierRow[] = earlier.flatMap((report) => reportRows(report.markdown).map((row) => ({ ...row, report: report.report })));
  const items: JudgeItem[] = [];
  const target = new Map<string, { module: ModuleTrend; row: ProblemRow; list: "added" | "cameBack" }>();
  let unmatchedEarlier = 0;
  const seenKeys = new Map<string, number>();
  for (const { module, row, list } of added) {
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
    target.set(key, { module, row, list });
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
    const { module, row, list } = hit;
    const rows = module.problems[list];
    const index = rows.indexOf(row);
    if (index < 0) continue;
    const earlier = answer.verdict === "existed" ? earlierRefOf(answer.previous) : undefined;
    const judged = { ...row, ...(earlier ? { earlier } : {}), previous: answer.previous, logicNow: answer.logicNow, reason: answer.reason };
    if (answer.verdict !== "existed") {
      // Same area, different behaviour now: still a new problem (it keeps its new impact).
      if (list === "added") {
        rows.splice(index, 1);
        module.newProblems = Math.max(0, module.newProblems - 1);
        module.problems.changed.push(judged);
      }
      continue;
    }
    // The same problem as a fixed row of the baseline report: one problem still open, not one fixed and one new.
    const pair = earlier ? fixedRowOf(trajectory, earlier) : null;
    if (pair) {
      rows.splice(index, 1);
      if (list === "added") module.newProblems = Math.max(0, module.newProblems - 1);
      else module.cameBack = Math.max(0, module.cameBack - 1);
      pair.module.problems.fixed.splice(pair.index, 1);
      pair.module.fixed = Math.max(0, pair.module.fixed - 1);
      pair.module.resolvedImpact -= severityWeight(pair.row.severity);
      if (list === "added") {
        module.newImpact -= row.impact ?? severityWeight(row.severity);
        if (row.serious) module.newSerious = Math.max(0, module.newSerious - 1);
      }
      const impact = severityWeight(pair.row.severity) - severityWeight(row.severity);
      if (impact !== 0) {
        module.severityChangeImpact += impact;
        module.problems.severityChanged.push({ ...row, earlier: earlier!, severityBefore: pair.row.severity, impact });
      } else module.unchanged++;
      module.problems.seenBefore.push({ ...judged, severityBefore: pair.row.severity });
    } else if (list === "added") {
      // Only in an older report: an old problem that came back, not scored.
      rows.splice(index, 1);
      module.newProblems = Math.max(0, module.newProblems - 1);
      module.newImpact -= row.impact ?? severityWeight(row.severity);
      if (row.serious) module.newSerious = Math.max(0, module.newSerious - 1);
      module.cameBack++;
      module.problems.cameBack.push({ ...row, ...(earlier ? { earlier } : {}) });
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
  const repos = { android: arg("--android-repo") || undefined, ios: arg("--ios-repo") || undefined };
  const changed = gitChangedFiles(repos);
  const total = totalSectionsFrom(arg("--modules-index"), history);
  let trajectory = computeTrajectory(current, history, changed, total, arg("--workspace") ?? null);
  // Code checks (src/code-check.ts): pair again by reading both reports, then confirm fixes and new problems in the code.
  const codeChecks = !/^(off|0|false|no)$/i.test(process.env.MIRROR_AI_TREND_CODE_CHECK ?? "") && !trajectory.firstCheck && existsSync(path.join(currentDir, "parity-report.md"));
  const { codeCheck, pairDecisions } = await import("./code-check.ts");
  const trendFns = { applyFixCheck, applyNewCheck, checkedHealth, itemsOf };
  const inputs = {
    current,
    currentMarkdown: codeChecks ? readFileSync(path.join(currentDir, "parity-report.md"), "utf8") : "",
    baselines: new Map(
      [...new Set(trajectory.modules.map((module) => module.baselineFolder).filter((folder): folder is string => !!folder))]
        .map((folder) => ({ folder, run: history.find((run) => run.folder === folder), file: path.join(historyDir, folder, "parity-report.md") }))
        .filter((item) => item.run && existsSync(item.file))
        .map((item) => [item.folder, { run: item.run!, markdown: readFileSync(item.file, "utf8") }] as const),
    ),
  };
  if (codeChecks) {
    try {
      const overrides = await pairDecisions(trendFns, trajectory, inputs);
      if (overrides.size) trajectory = computeTrajectory(current, history, changed, total, arg("--workspace") ?? null, overrides);
    } catch (error) {
      console.error(`trajectory: pair check skipped (${String((error as Error)?.message ?? error).slice(0, 160)})`);
    }
  }
  // Logic check of every "new" problem against the latest earlier reports of the same product.
  if (!/^(off|0|false|no)$/i.test(process.env.MIRROR_AI_TREND_LOGIC ?? "")) {
    const currentMd = path.join(currentDir, "parity-report.md");
    const mine = productOf(current.meta);
    const earlier = existsSync(historyDir)
      ? readdirSync(historyDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ dir: path.join(historyDir, entry.name), run: readRun(path.join(historyDir, entry.name)) }))
          .filter((item): item is { dir: string; run: Run } => !!item.run)
          .filter(({ run }) => run.meta.date < current.meta.date && run.folder !== current.folder && !(current.meta.sessionId && run.meta.sessionId === current.meta.sessionId))
          .filter(({ run }) => { const theirs = productOf(run.meta); return !mine || !theirs || mine === theirs; })
          .filter(({ run }) => isDiffRun(run) === isDiffRun(current))
          .filter(({ dir }) => existsSync(path.join(dir, "parity-report.md")))
          .sort((a, b) => b.run.meta.date.localeCompare(a.run.meta.date))
          .slice(0, Number(process.env.MIRROR_AI_JUDGE_REPORTS || 6))
          .map(({ dir, run }) => ({ report: run.folder, markdown: readFileSync(path.join(dir, "parity-report.md"), "utf8") }))
      : [];
    if (existsSync(currentMd)) await refineWithLogic(trajectory, readFileSync(currentMd, "utf8"), earlier);
    else trajectory.logicCheck = { status: "skipped", judged: 0, of: trajectory.newProblems, note: "parity-report.md not found beside summary.json" };
    console.error(`trajectory: logic check ${trajectory.logicCheck?.status}: ${trajectory.logicCheck?.note}`);
  }
  if (codeChecks && (repos.android || repos.ios)) {
    try {
      await codeCheck(trendFns, trajectory, inputs, repos, changed);
    } catch (error) {
      console.error(`trajectory: code check skipped (${String((error as Error)?.message ?? error).slice(0, 160)})`);
    }
  } else if (codeChecks) console.error("trajectory: code check skipped (no --android-repo / --ios-repo)");
  const json = JSON.stringify(trajectory, null, 2) + "\n";
  const out = arg("--out");
  if (out) writeFileSync(out, json);
  else process.stdout.write(json);
  console.error(
    `trajectory: ${trajectory.firstCheck ? "first check" : `${trajectory.result} ${trajectory.trendScore! > 0 ? "+" : ""}${trajectory.trendScore}`} · new ${trajectory.newProblems} · fixed ${trajectory.fixed} · came back ${trajectory.cameBack} · seen before ${trajectory.seenBefore} · changed ${trajectory.changedProblems} · serious security ${trajectory.newSerious}`,
  );
  return 0;
}

// realpath: /tmp and other symlinked paths still count as running this file directly.
const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (import.meta.url === entry) process.exitCode = await main(process.argv.slice(2));
