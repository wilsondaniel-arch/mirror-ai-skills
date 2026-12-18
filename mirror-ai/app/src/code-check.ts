/**
 * Code checks for the trend: the report text alone does not say whether a problem was fixed or
 * is new, so Claude reads the code.
 *
 * 1. Pair check (text only): rows the matcher paired but whose headings differ, and rows it left
 *    unpaired, are paired again by reading both reports; each section is then matched by those pairs.
 * 2. Fix check: a problem of the earlier report that is missing now counts as fixed only when the
 *    new code shows it fixed. None of its files changed: not fixed, without asking.
 * 3. New check: a problem reported for the first time counts as new only when the earlier code did
 *    not have it. None of its files changed: the earlier code had it, without asking.
 * Then the health scores are recomputed so they move only by real fixes and real new problems.
 *
 * Checks that cannot run (no repos, unknown commits, no claude CLI) leave the trend as it was, and
 * say so in trajectory.fixCheck / newCheck. A batch that fails or runs out of time leaves its rows
 * unconfirmed: not fixed, and still new, so an unanswered question never improves the score.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportRows, type ReportRow } from "./logic-judge.ts";
// Types only: trajectory.ts loads this file while it runs, so its functions come in through TrendFns.
import type { ChangedFiles, FixCheck, NewCheck, PairOverride, Run, Trajectory } from "./trajectory.ts";
import type * as TrajectoryModule from "./trajectory.ts";

/** The trajectory.ts functions the checks use, passed in by the caller. */
export type TrendFns = Pick<typeof TrajectoryModule, "applyFixCheck" | "applyNewCheck" | "checkedHealth" | "itemsOf">;

/** One question to Claude; answers with the structured output that matches `schema`. */
export interface AgentRequest {
  system: string;
  user: string;
  schema: object;
  /** Read-only access to the checkouts in this folder (./android and ./ios); none when unset. */
  codeDir?: string;
}
export type AgentFn = (request: AgentRequest) => Promise<unknown>;

export interface CodeCheckOptions {
  agent?: AgentFn;
  model?: string;
  /** Whole time budget for all the questions. */
  budgetMs?: number;
  concurrency?: number;
  log?: (line: string) => void;
}

const DEFAULT_MODEL = "claude-opus-5-5";

/** The claude CLI, with read-only tools (Read, Grep, Glob, git diff/log) when a code folder is given. */
export function claudeAgent(options: { model?: string; callTimeoutMs?: number } = {}): AgentFn {
  const model = options.model ?? process.env.MIRROR_AI_CODE_CHECK_MODEL ?? process.env.MIRROR_AI_JUDGE_MODEL ?? DEFAULT_MODEL;
  const callTimeoutMs = options.callTimeoutMs ?? 10 * 60_000;
  return (request) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mirror-code-check-"));
    const systemFile = path.join(dir, "system.txt");
    writeFileSync(systemFile, request.system);
    const tools = request.codeDir
      ? ["--tools", "Read,Grep,Glob,Bash", "--allowedTools", "Read", "Grep", "Glob", "Bash(git -C android diff:*)", "Bash(git -C ios diff:*)", "Bash(git -C android log:*)", "Bash(git -C ios log:*)"]
      : ["--tools", ""];
    const args = ["-p", "--model", model, ...tools, "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--system-prompt-file", systemFile, "--output-format", "json", "--json-schema", JSON.stringify(request.schema)];
    return new Promise((resolve, reject) => {
      const child = spawn("claude", args, { cwd: request.codeDir ?? dir, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const timer = setTimeout(() => child.kill("SIGKILL"), callTimeoutMs);
      const done = () => {
        clearTimeout(timer);
        rmSync(dir, { recursive: true, force: true });
      };
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", (error) => (done(), reject(error)));
      child.on("close", (code) => {
        done();
        const text = Buffer.concat(out).toString("utf8");
        try {
          const payload = JSON.parse(text) as { is_error?: boolean; result?: string; structured_output?: unknown };
          if (payload.is_error) return reject(new Error(String(payload.result ?? "claude error").slice(0, 300)));
          resolve(payload.structured_output ?? JSON.parse(payload.result ?? "{}"));
        } catch {
          reject(new Error(`claude exited ${code}: ${(Buffer.concat(err).toString("utf8") || text).slice(0, 300)}`));
        }
      });
      child.stdin.end(request.user);
    });
  };
}

/** Runs `ask` over batches, a few at a time, within the time budget; failed batches are logged and skipped. */
async function inBatches<T, R>(batches: T[][], ask: (batch: T[]) => Promise<R[]>, options: Required<Pick<CodeCheckOptions, "budgetMs" | "concurrency" | "log">>, what: string): Promise<{ results: R[]; failed: number }> {
  const deadline = Date.now() + options.budgetMs;
  const results: R[] = [];
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      if (deadline - Date.now() < 30_000) {
        failed += batch.length;
        options.log(`code check: time budget used up; ${batch.length} ${what} left unchecked`);
        continue;
      }
      try {
        results.push(...(await ask(batch)));
      } catch (error) {
        failed += batch.length;
        options.log(`code check: a batch of ${batch.length} ${what} failed (${String((error as Error)?.message ?? error).slice(0, 160)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, batches.length) }, worker));
  return { results, failed };
}

const chunk = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));
const cellsOf = (text: string) => text.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.replace(/:\d+(?:-\d+)?/g, "").replace(/\s+/g, " ").trim());
const headingOf = (row: ReportRow | undefined) => (row ? (cellsOf(row.text)[1] ?? "") : "");
const nameOf = (item: { id: string; area: string }) => `${item.id}|${item.area}`;

/** The report row for a problem: same section and id, the one whose text mentions its area when ids repeat. */
function rowFor(rows: ReportRow[], section: string, id: string, area: string): ReportRow | undefined {
  const same = rows.filter((row) => row.section === section && row.id === id);
  return same.find((row) => row.text.includes(area.replace(/`/g, "").split(" ")[0] ?? "")) ?? same[0];
}
const textFor = (rows: ReportRow[], section: string, id: string, area: string, kind = "") => rowFor(rows, section, id, area)?.text.slice(0, 1800) ?? `${id} ${area}${kind ? ` (${kind})` : ""}`;

/** Everything the checks read: the current run's report, and each baseline's report and run. */
export interface CheckInputs {
  current: Run;
  currentMarkdown: string;
  /** Baseline runs by folder, with their parity-report.md. */
  baselines: Map<string, { run: Run; markdown: string }>;
}

// ---------------------------------------------------------------- pair check

const PAIR_SYSTEM = `You match findings between two runs of an Android-vs-iOS parity audit of the same app.
Each run words, titles and numbers its findings afresh, so the same problem can have a different ID and title.
For each section you get OLD rows (earlier report) and NEW rows (later report). For EVERY NEW row, give the OLD row
that describes the SAME problem (same behaviour difference or risk in the same code), or null if no OLD row does.
Rules: each OLD row may be used at most once. Sharing a file or a topic is NOT enough: the described mismatch must be the same.
A narrower or broader rewording of the same mismatch counts as the same. Copy the keys exactly as given, without brackets. reason: one short sentence.`;
const PAIR_SCHEMA = {
  type: "object",
  properties: { results: { type: "array", items: { type: "object", properties: { section: { type: "string" }, now_key: { type: "string" }, old_key: { type: ["string", "null"] }, reason: { type: "string" } }, required: ["section", "now_key", "old_key", "reason"] } } },
  required: ["results"],
};

/**
 * Pairs again, by reading both reports, every section where the matcher paired rows whose headings
 * differ: those rows plus its unpaired rows (new, came back, fixed). Returns the decisions by section key.
 */
export async function pairDecisions(fns: TrendFns, trajectory: Trajectory, inputs: CheckInputs, options: CodeCheckOptions = {}): Promise<Map<string, PairOverride>> {
  const { itemsOf } = fns;
  const o = withDefaults(options);
  const nowRows = reportRows(inputs.currentMarkdown);
  const groups: { section: string; key: string; old: { key: string; text: string }[]; now: { key: string; text: string }[] }[] = [];
  for (const module of trajectory.modules) {
    const base = module.baselineFolder ? inputs.baselines.get(module.baselineFolder) : undefined;
    if (!base) continue;
    const oldRows = reportRows(base.markdown);
    const baseItems = itemsOf(base.run.summary.modules.find((item) => item.key === module.key) ?? ({ findings: [] } as never));
    const mismatched = module.problems.stillOpen.filter((row) => {
      if (row.earlier?.folder !== module.baselineFolder) return false;
      const now = rowFor(nowRows, module.label, row.id, row.area);
      const before = oldRows.find((item) => item.section === row.earlier!.section && item.id === row.earlier!.id);
      return !!now && !!before && headingOf(now) !== headingOf(before);
    });
    if (!mismatched.length) continue;
    const old = new Map<string, { key: string; text: string }>();
    const now = new Map<string, { key: string; text: string }>();
    for (const row of mismatched) {
      // The matched current item keeps its own name; the open row shows the earlier heading.
      const current = itemsOf(inputs.current.summary.modules.find((item) => item.key === module.key)!).find((item) => item.id === row.id && row.files.join() === item.files.join()) ?? { id: row.id, area: row.area };
      now.set(nameOf(current), { key: nameOf(current), text: textFor(nowRows, module.label, current.id, current.area) });
      const earlier = baseItems.find((item) => item.id === row.earlier!.id);
      if (earlier) old.set(nameOf(earlier), { key: nameOf(earlier), text: textFor(oldRows, row.earlier!.section, earlier.id, earlier.area) });
    }
    for (const row of [...module.problems.fixed, ...(module.problems.notFixed ?? [])]) old.set(nameOf(row), { key: nameOf(row), text: textFor(oldRows, module.label, row.id, row.area, row.kind) });
    for (const row of [...module.problems.added, ...(module.problems.changed ?? []), ...module.problems.cameBack]) now.set(nameOf(row), { key: nameOf(row), text: textFor(nowRows, module.label, row.id, row.area, row.kind) });
    groups.push({ section: module.label, key: module.key, old: [...old.values()], now: [...now.values()] });
  }
  if (!groups.length) return new Map();
  // About 70 rows per question.
  const batches: (typeof groups)[] = [];
  let current: typeof groups = [];
  let size = 0;
  for (const group of [...groups].sort((a, b) => b.old.length + b.now.length - (a.old.length + a.now.length))) {
    const n = group.old.length + group.now.length;
    if (current.length && size + n > 70) (batches.push(current), (current = []), (size = 0));
    current.push(group);
    size += n;
  }
  if (current.length) batches.push(current);
  const ask = async (batch: typeof groups) => {
    const user = batch
      .map((group) => `=== SECTION: ${group.section}\nOLD rows:\n${group.old.map((row) => `[${row.key}] ${row.text}`).join("\n")}\n\nNEW rows:\n${group.now.map((row) => `[${row.key}] ${row.text}`).join("\n")}`)
      .join("\n\n");
    const raw = (await o.agent({ system: PAIR_SYSTEM, user, schema: PAIR_SCHEMA })) as { results?: { section: string; now_key: string; old_key: string | null }[] };
    return (raw?.results ?? []).map((answer) => ({ ...answer, batch }));
  };
  const { results, failed } = await inBatches(batches.map((batch) => [batch]), (wrapped) => ask(wrapped[0]), o, "sections");
  const overrides = new Map<string, PairOverride>();
  const resolve = (key: string | null, names: string[]): string | null | undefined => {
    if (key === null) return null;
    const clean = key.trim().replace(/^\[|\]$/g, "").trim();
    if (names.includes(clean)) return clean;
    const byId = names.filter((name) => name.split("|")[0] === clean.split("|")[0].trim());
    return byId.length === 1 ? byId[0] : undefined;
  };
  for (const group of groups) {
    const answers = results.filter((answer) => answer.section === group.section);
    if (!answers.length) continue; // not answered: the matcher's pairs stand
    const oldNames = group.old.map((row) => row.key);
    const nowNames = group.now.map((row) => row.key);
    const pairs: [string, string][] = [];
    const usedOld = new Set<string>();
    const settledNow = new Set<string>();
    for (const answer of answers) {
      const nowName = resolve(answer.now_key, nowNames);
      const oldName = resolve(answer.old_key, oldNames);
      if (!nowName || oldName === undefined) continue;
      settledNow.add(nowName);
      if (oldName && !usedOld.has(oldName)) (pairs.push([oldName, nowName]), usedOld.add(oldName));
    }
    // Only rows with an answer are settled by it; a row left out keeps the matcher's decision.
    if (settledNow.size < nowNames.length) continue;
    overrides.set(group.key, { pairs, oldRows: oldNames, nowRows: nowNames });
  }
  o.log(`code check: pair check of ${groups.length} section(s): ${overrides.size} re-paired${failed ? `, ${failed} section(s) unanswered` : ""}`);
  return overrides;
}

// ---------------------------------------------------------------- fix and new checks

const FIX_SYSTEM = (otherAndroid: string, otherIos: string) => `You verify whether problems from an earlier Android-vs-iOS parity audit are fixed in the NEW code.
The working directory has two read-only checkouts at the NEW commits: ./android and ./ios.
The OLD commits (when the problem was reported) are: android ${otherAndroid || "unknown"}, ios ${otherIos || "unknown"}.
Use \`git -C android diff ${otherAndroid || "<old>"} HEAD -- <path>\` / \`git -C ios diff ${otherIos || "<old>"} HEAD -- <path>\` to see what changed, and Read/Grep/Glob to read the current code.
Cited paths may be relative to the repo root or to a sub-folder; search for the file name when a path does not exist.

For each problem decide:
- "fixed": the NEW code clearly no longer has the described problem (the two platforms now behave the same in that respect, or the risky code is gone and not replaced by the same problem). Point to the exact current code.
- "still_there": the NEW code still shows the described problem.
- "cant_tell": the description is too vague, the code cannot be found, or the evidence is mixed.
Be strict: a problem is fixed only if you can show it in the current code. A refactor that keeps the same behaviour is still_there.
Answer every key once, copying it exactly. reason: one plain sentence. evidence: file:line references in the NEW code.`;

const NEW_SYSTEM = (otherAndroid: string, otherIos: string) => `You check whether problems reported by a LATER Android-vs-iOS parity audit already existed in the EARLIER code.
The working directory has two read-only checkouts at the EARLIER commits: ./android and ./ios.
The LATER commits (where the problem was reported) are: android ${otherAndroid || "unknown"}, ios ${otherIos || "unknown"}.
Use \`git -C android diff HEAD ${otherAndroid || "<later>"} -- <path>\` / \`git -C ios diff HEAD ${otherIos || "<later>"} -- <path>\` to see what changed between them, and Read/Grep/Glob to read the earlier code.
Cited paths and line numbers refer to the LATER code; paths may be relative to the repo root or a sub-folder; search for the file name when a path does not exist.

For each problem decide:
- "existed": the EARLIER code already has the described problem (the same behaviour difference or risk). Point to the earlier code.
- "introduced": the described problem is not in the EARLIER code; a change between the two commits created it. Point to the change.
- "cant_tell": the description is too vague, the code cannot be found, or the evidence is mixed.
Be strict: say "introduced" only if you can show the change that created it; say "existed" only if you can show it in the earlier code.
Answer every key once, copying it exactly. reason: one plain sentence. evidence: file:line references (earlier code, or the change).`;

const verdictSchema = (verdicts: string[]) => ({
  type: "object",
  properties: { results: { type: "array", items: { type: "object", properties: { key: { type: "string" }, verdict: { type: "string", enum: verdicts }, reason: { type: "string" }, evidence: { type: "string" } }, required: ["key", "verdict", "reason", "evidence"] } } },
  required: ["results"],
});

interface Question {
  key: string;
  severity: string;
  files: string[];
  text: string;
}

const questionText = (batch: Question[], intro: string) =>
  `${intro}\n\n${batch.map((item) => `KEY: ${item.key}\nSeverity: ${item.severity}\nCited files: ${item.files.join(", ") || "(none)"}\nDescription: ${item.text}`).join("\n\n")}`;

/** Read-only checkouts of one commit per platform, made from the given repos; removed by `close`. */
function checkouts(repos: { android?: string; ios?: string }, commits: { android?: string; ios?: string }, log: (line: string) => void): { dir: string; close: () => void } | null {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mirror-code-"));
  const made: [string, string][] = [];
  for (const platform of ["android", "ios"] as const) {
    const repo = repos[platform];
    const commit = commits[platform];
    if (!repo || !commit) continue;
    const target = path.join(dir, platform);
    try {
      try {
        execFileSync("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
      } catch {
        execFileSync("git", ["-C", repo, "fetch", "--quiet", "--no-tags", "origin", commit], { stdio: "ignore", timeout: 300_000 });
      }
      execFileSync("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", target, commit], { stdio: "ignore", timeout: 600_000 });
      made.push([repo, target]);
    } catch (error) {
      log(`code check: no ${platform} checkout at ${commit.slice(0, 9)} (${String((error as Error)?.message ?? error).slice(0, 120)})`);
    }
  }
  const close = () => {
    for (const [repo, target] of made) {
      try {
        execFileSync("git", ["-C", repo, "worktree", "remove", "--force", target], { stdio: "ignore" });
      } catch {
        /* removed below */
      }
    }
    rmSync(dir, { recursive: true, force: true });
    for (const [repo] of made) {
      try {
        execFileSync("git", ["-C", repo, "worktree", "prune"], { stdio: "ignore" });
      } catch {
        /* nothing to prune */
      }
    }
  };
  if (!made.length) {
    close();
    return null;
  }
  return { dir, close };
}

const withDefaults = (options: CodeCheckOptions) => ({
  agent: options.agent ?? claudeAgent({ model: options.model }),
  budgetMs: options.budgetMs ?? Number(process.env.MIRROR_AI_CODE_CHECK_BUDGET_MS || 25 * 60_000),
  concurrency: options.concurrency ?? Number(process.env.MIRROR_AI_CODE_CHECK_CONCURRENCY || 4),
  log: options.log ?? ((line: string) => console.error(line)),
});

/**
 * Fix check and new check of every compared section, then the code-checked health. Sections whose
 * baseline commits or repos are unknown are left as they are.
 */
export async function codeCheck(fns: TrendFns, trajectory: Trajectory, inputs: CheckInputs, repos: { android?: string; ios?: string }, changedFiles: ChangedFiles, options: CodeCheckOptions = {}): Promise<Trajectory> {
  const { applyFixCheck, applyNewCheck, checkedHealth } = fns;
  const o = withDefaults(options);
  const nowRows = reportRows(inputs.currentMarkdown);
  const now = { android: inputs.current.meta.android?.commit, ios: inputs.current.meta.ios?.commit };
  const fixVerdicts = new Map<string, FixCheck>();
  const newVerdicts = new Map<string, NewCheck>();
  const checkedModules = new Set<string>();
  const unchangedNote = (files: string[], what: string) => `None of its files changed since the last report (${[...new Set(files.map((file) => file.split("/").pop()))].join(", ")}), so ${what}.`;

  const folders = [...new Set(trajectory.modules.map((module) => module.baselineFolder).filter((folder): folder is string => !!folder))];
  for (const folder of folders) {
    const base = inputs.baselines.get(folder);
    if (!base) continue;
    const before = { android: base.run.meta.android?.commit, ios: base.run.meta.ios?.commit };
    const changed = ["android", "ios"].map((platform) => changedFiles(before[platform as "android"], now[platform as "android"], platform as "android"));
    if (changed.every((set) => set === null)) {
      o.log(`code check: changed files since ${folder} unknown; its sections are not code-checked`);
      continue;
    }
    const changedPaths = changed.flatMap((set) => [...(set ?? [])]);
    const touched = (files: string[]) => files.some((file) => changedPaths.some((changedPath) => changedPath === file || changedPath.endsWith(`/${file}`) || file.endsWith(`/${changedPath}`)));
    const oldRows = reportRows(base.markdown);
    const modules = trajectory.modules.filter((module) => module.baselineFolder === folder);
    const fixQuestions: Question[] = [];
    const newQuestions: Question[] = [];
    for (const module of modules) {
      checkedModules.add(module.key);
      for (const row of module.problems.fixed) {
        const key = `${module.label} ${row.id}|${row.area}`;
        if (row.files.length && !touched(row.files)) fixVerdicts.set(key, { verdict: "code_unchanged", reason: unchangedNote(row.files, "it cannot be fixed") });
        else fixQuestions.push({ key, severity: row.severity, files: row.files, text: textFor(oldRows, module.label, row.id, row.area, row.kind) });
      }
      for (const row of [...module.problems.added, ...(module.problems.changed ?? []), ...module.problems.cameBack]) {
        const key = `${module.label} ${row.id}|${row.area}`;
        if (row.files.length && !touched(row.files)) newVerdicts.set(key, { verdict: "code_unchanged", reason: unchangedNote(row.files, "the earlier code had it too") });
        else newQuestions.push({ key, severity: row.severity, files: row.files, text: textFor(nowRows, module.label, row.id, row.area, row.kind) });
      }
    }
    const ask = async (questions: Question[], commits: { android?: string; ios?: string }, system: string, verdicts: string[], intro: string, into: Map<string, FixCheck | NewCheck>, what: string) => {
      if (!questions.length) return;
      const code = checkouts(repos, commits, o.log);
      if (!code) {
        o.log(`code check: no checkout for ${what}; ${questions.length} left unchecked`);
        return;
      }
      try {
        const askBatch = async (batch: Question[]) => {
          const answers = ((await o.agent({ system, user: questionText(batch, intro), schema: verdictSchema(verdicts), codeDir: code.dir })) as { results?: { key: string; verdict: string; reason: string; evidence: string }[] })?.results ?? [];
          // Match each answer to its question: the exact key, else the one question of the batch with that section and id.
          return answers.flatMap((answer) => {
            const key = answer.key.trim().replace(/^\[|\]$/g, "").trim();
            const exact = batch.find((question) => question.key === key);
            const byId = batch.filter((question) => question.key.split("|")[0] === key.split("|")[0].trim());
            const question = exact ?? (byId.length === 1 ? byId[0] : undefined);
            return question ? [{ key: question.key, check: { verdict: answer.verdict, reason: answer.reason, evidence: answer.evidence } as FixCheck & NewCheck }] : [];
          });
        };
        const { results } = await inBatches(chunk(questions, 8), askBatch, o, what);
        for (const { key, check } of results) into.set(key, check);
        // Ask once more about any question left without an answer.
        const left = questions.filter((question) => !into.has(question.key));
        if (left.length) {
          o.log(`code check: asking again about ${left.length} ${what} left without an answer`);
          const again = await inBatches(chunk(left, 4), askBatch, o, what);
          for (const { key, check } of again.results) into.set(key, check);
        }
      } finally {
        code.close();
      }
    };
    await ask(fixQuestions, now, FIX_SYSTEM(before.android ?? "", before.ios ?? ""), ["fixed", "still_there", "cant_tell"], "Problems to verify (from the old report):", fixVerdicts, "fixed problems");
    await ask(newQuestions, before, NEW_SYSTEM(now.android ?? "", now.ios ?? ""), ["existed", "introduced", "cant_tell"], "Problems to check (from the later report):", newVerdicts, "new problems");
  }
  if (!checkedModules.size) {
    trajectory.fixCheck = null;
    trajectory.newCheck = null;
    return trajectory;
  }
  applyFixCheck(trajectory, fixVerdicts, "Checked by Claude with read-only access to the new code.", checkedModules);
  applyNewCheck(trajectory, newVerdicts, "Checked by Claude with read-only access to the earlier code.");
  checkedHealth(trajectory);
  o.log(`code check: fixed ${trajectory.fixCheck?.fixed}/${trajectory.fixCheck?.checked} confirmed · new ${(trajectory.newCheck?.introduced ?? 0) + (trajectory.newCheck?.cantTell ?? 0)}/${trajectory.newCheck?.checked} kept`);
  return trajectory;
}
