/**
 * How a run's branch is shown everywhere (report indexes, report header, Jira, PR):
 * one name when Android and iOS were audited on the same branch, else both,
 * `Android: <branch> · iOS: <branch>`.
 */
export type BranchRun = {
  branch?: string;
  android?: { branch?: string } | string;
  ios?: { branch?: string } | string;
  /** New-code audit: the base branch per platform. */
  diff?: { android?: { base?: string }; ios?: { base?: string } };
};

/** "new code since sprint-23" for a new-code audit (both bases when they differ), else "". */
export function newCodeLabel(run: Pick<BranchRun, "diff">, opts: { short?: boolean } = {}): string {
  const name = (b: string) => (opts.short ? b.split("/").pop()! : b);
  const android = run.diff?.android?.base?.trim();
  const ios = run.diff?.ios?.base?.trim();
  if (!android && !ios) return "";
  if (android && ios && android !== ios) return `new code since Android: ${name(android)} · iOS: ${name(ios)}`;
  return `new code since ${name((android ?? ios)!)}`;
}

const side = (v: BranchRun["android"]) => (typeof v === "object" && v ? v.branch?.trim() : undefined) || undefined;

export function branches(run: BranchRun): { android?: string; ios?: string } {
  const fallback = run.branch?.trim() || undefined;
  return { android: side(run.android) ?? fallback, ios: side(run.ios) ?? fallback };
}

/** `feature/Sprint-21`, or `Android: feature/Sprint-21 · iOS: feature/Sprint-22` when they differ. */
export function branchLabel(run: BranchRun, opts: { short?: boolean; fallback?: string } = {}): string {
  const { android, ios } = branches(run);
  const name = (b: string) => (opts.short ? b.split("/").pop()! : b);
  const since = newCodeLabel(run, opts);
  const tail = since ? ` (${since})` : "";
  if (android && ios && android !== ios) return `Android: ${name(android)} · iOS: ${name(ios)}${tail}`;
  const one = android ?? ios;
  return one ? `${name(one)}${tail}` : (opts.fallback ?? "");
}
