/**
 * Is a "new" problem really new? Wording is not enough: each run rewords,
 * renumbers, re-rates and sometimes moves a finding to another section or type.
 * This reads the logic of the current finding and of the earlier findings most
 * likely to be the same (shared files, code names, literals, endpoints, from any
 * section of the earlier reports of the same product) and asks Claude for a
 * verdict:
 *
 *   existed  same behaviour and root cause as an earlier finding
 *   changed  same code area and topic, but the behaviour described is now different
 *   new      no earlier finding has that logic
 *
 * Transport: the `claude` CLI on the subscription login (as the audit), or the
 * Messages API when ANTHROPIC_API_KEY is set. Any failure leaves an item unjudged,
 * so callers keep their own answer for it.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Verdict = "existed" | "changed" | "new";

export interface ReportRow {
  section: string;
  id: string;
  text: string;
}

export interface EarlierRow extends ReportRow {
  /** Which report it came from, e.g. "Caribbean-ALL-SEC-2026-11-18". */
  report: string;
}

export interface JudgeItem {
  /** Section + ID in the current report, e.g. "Auto pay BL-04". */
  key: string;
  severity: string;
  type: string;
  now: string;
  candidates: { ref: string; text: string }[];
}

export interface Judgement {
  key: string;
  verdict: Verdict;
  /** "<report> · <section> <id>" of the earlier finding, or null. */
  previous: string | null;
  logicNow: string;
  reason: string;
}

export type JudgeFn = (items: JudgeItem[]) => Promise<Map<string, Judgement>>;

/** Every finding row of a parity report: BL / SEC / UI rows and API rows (first cell in backticks), with their section. */
export function reportRows(markdown: string): ReportRow[] {
  const rows: ReportRow[] = [];
  let section: string | null = null;
  for (const line of markdown.split("\n")) {
    const heading = /^# Business logic audit — (.+)$/.exec(line);
    if (heading) {
      section = heading[1].trim();
      continue;
    }
    const trimmed = line.trim();
    if (section && (/^\|\s*\**(BL|SEC|UI)-\d+/.test(trimmed) || /^\|\s*`[^`]+`/.test(trimmed))) {
      rows.push({ section, id: trimmed.split("|")[1].trim().replace(/\*/g, ""), text: trimmed });
    }
  }
  return rows;
}

const FILE = /[A-Za-z0-9_+-]+\.(?:kt|kts|swift|java|xml|plist|gradle|json)\b/g;
const fileSet = (text: string) => new Set(text.match(FILE) ?? []);
/** Code names, string literals and endpoints: `setUserSecret`, "1234567890", `refresh-token`. Paths are left to fileSet. */
const nameSet = (text: string) =>
  new Set([
    ...(text.match(/`([^`/]{3,60})`/g) ?? []).map((value) => value.replace(/`/g, "").toLowerCase()),
    ...(text.match(/"[^"]{3,40}"/g) ?? []).map((value) => value.toLowerCase()),
  ]);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} …` : text);

/**
 * The earlier findings most likely to describe the same problem: shared files
 * count most, then shared code names / literals / endpoints, then the same
 * section. Any section and type qualifies, since findings move between them.
 */
export function shortlist(now: ReportRow, earlier: EarlierRow[], max = 6): { ref: string; text: string }[] {
  const files = fileSet(now.text);
  const names = nameSet(now.text);
  return earlier
    .map((row, order) => {
      const theirFiles = fileSet(row.text);
      const theirNames = nameSet(row.text);
      let score = 0;
      for (const file of files) if (theirFiles.has(file)) score += 3;
      for (const name of names) if (theirNames.has(name)) score += 2;
      if (row.section === now.section) score += 1;
      return { row, score, order };
    })
    .filter((candidate) => candidate.score >= 2)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, max)
    .map(({ row }) => ({ ref: `${row.report} · ${row.section} ${row.id}`, text: clip(row.text, 900) }));
}

export const JUDGE_RULES = `You compare Android-vs-iOS parity findings of the same app across two audit runs. For each CURRENT finding, decide by its LOGIC, not its wording, whether the same underlying problem was already reported in an EARLIER finding.

For each item:
1. Read the current row and work out its logic: what Android does, what iOS does, and the root cause of the difference (or the security flaw).
2. Read each earlier candidate the same way.
3. Decide:
   - "existed": an earlier finding describes the same behaviour difference / same flaw with the same root cause in the same code area, even if reworded, renumbered, moved to another section, changed type (logic <-> security) or re-rated in severity.
   - "changed": an earlier finding covers the same code area and topic, but the behaviour described is materially different now (e.g. it said a check exists and now it is missing, another platform is now affected, or the opposite platform).
   - "new": no candidate describes that logic. A candidate that only touches the same file but is about a different behaviour does NOT count.
Edge cases:
   - The earlier finding said the OPPOSITE about the same mechanism (e.g. "push URLs go through an allowlist" then, "push URLs are opened with no check" now): "changed", never "new".
   - The same flaw now also affects ANOTHER platform (e.g. iOS only then, both now) or the other platform instead: "changed", not "existed".
   - Only the severity, confidence, section, ID, type or wording differs: "existed".
Be strict and fair: sharing a file or a category name ("Client-side trust") does not make two findings the same; different wording does not make them different.

Answer for every item, using its exact key. "previous" is the ref of the matching earlier candidate (copy it exactly) or null for "new". "logicNow" is one plain sentence. "reason" is one short sentence.`;

const SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          verdict: { type: "string", enum: ["existed", "changed", "new"] },
          previous: { type: ["string", "null"] },
          logicNow: { type: "string" },
          reason: { type: "string" },
        },
        required: ["key", "verdict", "previous", "logicNow", "reason"],
      },
    },
  },
  required: ["results"],
};

function userMessage(items: JudgeItem[]): string {
  return `Judge these ${items.length} current findings. Reply with JSON only: {"results": [...]}, one entry per item.\n\n${JSON.stringify(
    items.map((item) => ({ key: item.key, severity: item.severity, type: item.type, current: item.now, earlierCandidates: item.candidates })),
    null,
    1,
  )}`;
}

function parseResults(raw: unknown): Judgement[] {
  const value = typeof raw === "string" ? JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")) : raw;
  const results = (value as { results?: unknown }).results;
  if (!Array.isArray(results)) throw new Error("no results array");
  return results.filter((entry): entry is Judgement => !!entry && typeof entry === "object" && ["existed", "changed", "new"].includes((entry as Judgement).verdict));
}

function runClaudeCli(model: string, system: string, user: string, timeoutMs: number): Promise<unknown> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mirror-judge-"));
  const systemFile = path.join(dir, "system.txt");
  writeFileSync(systemFile, system);
  const args = ["-p", "--model", model, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--system-prompt-file", systemFile, "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA)];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", args, { cwd: dir, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
      const text = Buffer.concat(out).toString("utf8");
      try {
        const payload = JSON.parse(text) as { is_error?: boolean; result?: string; structured_output?: unknown };
        if (payload.is_error) return reject(new Error(String(payload.result ?? "claude error").slice(0, 300)));
        resolve(payload.structured_output ?? payload.result ?? "");
      } catch {
        reject(new Error(`claude exited ${code}: ${(Buffer.concat(err).toString("utf8") || text).slice(0, 300)}`));
      }
    });
    child.stdin.end(user);
  });
}

async function runMessagesApi(model: string, system: string, user: string): Promise<unknown> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  const response = await client.messages.create({ model, max_tokens: 16000, system, messages: [{ role: "user", content: user }] });
  return response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/**
 * Judges items in batches with Claude. Items in a batch that fails or runs out
 * of the time budget come back unjudged (missing from the map).
 */
export function claudeJudge(options: { model?: string; batchSize?: number; concurrency?: number; budgetMs?: number; callTimeoutMs?: number; log?: (line: string) => void } = {}): JudgeFn {
  // Opus by default: on the Sprint 21 → 23 check it agreed with a careful per-item review on 102/104 problems (Sonnet: 92/104).
  const model = options.model ?? process.env.MIRROR_AI_JUDGE_MODEL ?? "claude-opus-5-5";
  const batchSize = options.batchSize ?? 12;
  const concurrency = options.concurrency ?? 3;
  const budgetMs = options.budgetMs ?? Number(process.env.MIRROR_AI_JUDGE_BUDGET_MS || 8 * 60_000);
  const callTimeoutMs = options.callTimeoutMs ?? 5 * 60_000;
  const log = options.log ?? ((line: string) => console.error(line));
  const useApi = !!process.env.ANTHROPIC_API_KEY?.trim();
  return async (items) => {
    const results = new Map<string, Judgement>();
    const batches: JudgeItem[][] = [];
    for (let index = 0; index < items.length; index += batchSize) batches.push(items.slice(index, index + batchSize));
    const deadline = Date.now() + budgetMs;
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        const left = deadline - Date.now();
        if (left < 30_000) {
          log(`logic check: time budget used up; ${batch.length} item(s) left unjudged`);
          continue;
        }
        try {
          const raw = useApi ? await runMessagesApi(model, JUDGE_RULES, userMessage(batch)) : await runClaudeCli(model, JUDGE_RULES, userMessage(batch), Math.min(callTimeoutMs, left));
          for (const judgement of parseResults(raw)) if (batch.some((item) => item.key === judgement.key)) results.set(judgement.key, judgement);
        } catch (error) {
          log(`logic check: a batch of ${batch.length} failed (${String((error as Error)?.message ?? error).slice(0, 160)}); keeping the earlier answer for those`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    return results;
  };
}
