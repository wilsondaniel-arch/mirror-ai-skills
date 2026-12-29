import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendPass } from "../src/append-report.ts";
import { differentCode, cutShortIn } from "../src/audit-cli.ts";
import { buildChunks, removedWindow, splitIntoParts } from "../src/budget-audit.ts";
import { repoDiff, type DiffScope } from "../src/diff-scope.ts";
import { addShown, emptyShown, measureCoverage, secondPassOutdated, unreadNewCode, withCoverage } from "../src/new-code-coverage.ts";
import { parseRemoved, removedCodeDef, removedScope } from "../src/removed-code.ts";
import { parseReport, renderReportUi } from "../src/report-ui.ts";
import { summarizeReport } from "../src/report-summary.ts";

const bodyOf = (count: number) => Array.from({ length: count }, (_, i) => `>${i + 1}|${i % 25 === 0 ? `fun step${i}() {` : `  call(${i})`}`).join("\n");
const numbers = (text: string) => new Set(text.split("\n").map((line) => Number(/^>?(\d+)\|/.exec(line)?.[1])));

test("a large file is split into parts that together hold every line, joined at declarations", () => {
  const body = bodyOf(1000);
  const parts = splitIntoParts(body, 3000);
  assert.ok(parts.length > 3);
  assert.ok(parts.every((part) => part.length <= 3000));
  assert.deepEqual(numbers(parts.join("\n")), numbers(body));
  assert.match(parts[1], /^>\d+\|fun step/m);
  assert.deepEqual(splitIntoParts("1|a", 3000), ["1|a"]);
});

test("a line longer than a part is marked as cut and the split still ends", () => {
  const parts = splitIntoParts(`>1|${"x".repeat(9000)}\n>2|b`, 1000);
  assert.ok(parts.every((part) => part.length <= 1000));
  assert.match(parts[0], /\[line cut\]$/);
});

test("in a new-code audit changed files are never cut; whole-code audits still cut", () => {
  const file = (name: string, changed: boolean) => ({ source: { relativePath: name, text: "", lower: "" }, body: bodyOf(1200), lines: 1200, changed });
  const side = (platform: "Android" | "iOS", files: ReturnType<typeof file>[]) => ({ platform, root: "/r", files, matched: files.length });
  const args = [side("Android", [file("Big.kt", true)]), side("iOS", [file("Old.swift", false)])] as const;
  const whole = buildChunks(...args, Number.MAX_SAFE_INTEGER, 20_000, { wholeChanged: true });
  const big = whole.chunks.flatMap((chunk) => chunk.android);
  assert.ok(big.length > 1 && big.every((item) => !item.cutAtLine && item.part?.count === big.length));
  assert.deepEqual(numbers(big.map((item) => item.body).join("\n")), numbers(bodyOf(1200)));
  assert.deepEqual(whole.uninspected, { android: [], ios: [] });
  assert.ok(buildChunks(...args, 40, 20_000).chunks.flatMap((chunk) => chunk.android).some((item) => item.cutAtLine));
});

const DIFF = [
  "diff --git a/app/Pay.kt b/app/Pay.kt",
  "--- a/app/Pay.kt",
  "+++ b/app/Pay.kt",
  "@@ -10,5 +10,4 @@",
  " fun pay(amount: Int) {",
  "-    require(amount > 0)",
  "-    logPayment(amount, user)",
  "+    submit(amount)",
  "     done()",
  " }",
  "@@ -40,2 +39,3 @@",
  " fun other() {",
  "+    logPayment(amount, user)",
  " }",
  "diff --git a/app/Gone.kt b/app/Gone.kt",
  "--- a/app/Gone.kt",
  "+++ /dev/null",
  "@@ -1,2 +0,0 @@",
  "-import a.b",
  "-fun gone() = 1",
  "diff --git a/app/src/test/PayTest.kt b/app/src/test/PayTest.kt",
  "--- a/app/src/test/PayTest.kt",
  "+++ b/app/src/test/PayTest.kt",
  "@@ -1,1 +0,0 @@",
  "-fun testOnly() = 1",
].join("\n");

test("removed code is shown with its replacement; moved lines, deleted files and tests are told apart", () => {
  const files = parseRemoved(DIFF);
  assert.deepEqual(files.map((file) => file.relativePath), ["app/Pay.kt", "app/Gone.kt"]);
  assert.match(files[0].body, /^-11\| require\(amount > 0\)$/m);
  assert.match(files[0].body, /^~12\| logPayment/m);
  assert.match(files[0].body, /^>11\| submit\(amount\)$/m);
  assert.deepEqual(files[0].removed, [11, 12]);
  assert.equal(files[0].moved, 1);
  assert.equal(files[1].deleted, true);
  assert.deepEqual(files[1].removed, [2]);
});

function repo(before: Record<string, string>, after: Record<string, string | null>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "mirror-ai-coverage-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  const write = (files: Record<string, string | null>) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name);
      if (text === null) rmSync(file);
      else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
  };
  git("init", "-q", "-b", "base");
  write(before);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("checkout", "-qb", "work");
  write(after);
  git("add", "-A");
  git("commit", "-qm", "work");
  return root;
}

test("coverage counts every new line once and names what was not read", () => {
  const android = repo({ "app/Pay.kt": "fun pay() {\n  check()\n}\n" }, { "app/Pay.kt": "import a.b\n\nfun pay() {\n  one()\n  two()\n}\n", "app/src/test/PayTest.kt": "fun t() = 1\n", "res/a.xml": "<a/>\n" });
  const ios = repo({ "App/Pay.swift": "func a() {}\n" }, { "App/Pay.swift": "func a() {}\nfunc b() {}\n" });
  try {
    const scope: DiffScope = { android: repoDiff(android, "base"), ios: repoDiff(ios, "base") };
    const shown = addShown(emptyShown(), { android: new Map([["app/Pay.kt", new Set([4])]]), ios: new Map([["App/Pay.swift", new Set([2])]]) });
    assert.deepEqual([...unreadNewCode(android, ios, scope, shown).android], [["app/Pay.kt", [[5, 5]]]]);
    const removed = { android: { total: 1, sent: 1 }, ios: { total: 0, sent: 0 } };
    const partial = measureCoverage({ androidPath: android, iosPath: ios, scope, shown, removed });
    assert.equal(partial.complete, false);
    assert.equal(secondPassOutdated({ ...partial, passes: 2 }), false);
    assert.equal(secondPassOutdated({ ...partial, passes: 2, auditedWith: undefined }), true);
    assert.equal(secondPassOutdated({ ...partial, auditedWith: undefined }), false);
    assert.deepEqual(partial.unread, [{ platform: "Android", file: "app/Pay.kt", lines: "5" }]);
    for (const side of [partial.android, partial.ios]) assert.equal(side.sent + side.skipped + side.outside + side.unread, side.newLines);
    assert.deepEqual(partial.notScanned.map((item) => item.reason).sort(), ["not Kotlin, Java or Swift code", "test code"]);
    addShown(shown, { android: new Map([["app/Pay.kt", new Set([5])]]), ios: new Map() });
    assert.equal(measureCoverage({ androidPath: android, iosPath: ios, scope, shown, removed }).complete, true);
    assert.equal(measureCoverage({ androidPath: android, iosPath: ios, scope, shown, removed: { ...removed, android: { total: 2, sent: 1 } } }).complete, false);
    assert.deepEqual(removedCodeDef(android, ios, scope)?.files, { android: ["app/Pay.kt"], ios: [] });
    assert.ok(removedScope(android, ios, scope).android.files.get("app/Pay.kt")!.length > 0);

    const page = withCoverage(REPORT, partial);
    assert.equal(withCoverage(page, partial), page);
    assert.equal(parseReport(page).modules.length, 1);
    assert.match(renderReportUi(page).html, /New code coverage: incomplete/);
    assert.equal(summarizeReport(page).score, summarizeReport(REPORT).score);
  } finally {
    rmSync(android, { recursive: true, force: true });
    rmSync(ios, { recursive: true, force: true });
  }
});

const matrix = (...rows: string[]) => ["### 1. Business Logic Difference Matrix", "", "| ID | Area | Android | iOS | Impact | Severity | Confidence |", "|---|---|---|---|---|---|---|", ...rows, ""].join("\n");
const security = (rows: string[], high: number) =>
  ["### 4. Security Analysis", "", "#### Security findings", "", ...(rows.length ? ["| ID | Rule | Domain | MASVS | Platform | Android | iOS | Impact | Severity | Confidence |", "|---|---|---|---|---|---|---|---|---|---|", ...rows] : ["None."]), "", "#### Counts", "", "| Platform | Critical | High | Medium | Low | Info |", "|---|---|---|---|---|---|", `| Android | 0 | ${high} | 0 | 0 | 0 |`, "| iOS | 0 | 0 | 0 | 0 | 0 |", ""].join("\n");
const note = "> **Budget audit coverage** — scanned 2/2 matching Android and 1/1 matching iOS files; 1 cut short.";
const REPORT = `# Business logic audit — Shop\n\n${matrix("| BL-01 | A | `A.kt:1` | `A.swift:1` | x | Medium | Confirmed |")}\n${security([], 0)}\n${note}\n`;

test("a second pass adds its rows to the same tables with new numbers and changes nothing else", () => {
  const sec = "| SEC-01 | NEW | Storage | MASVS-STORAGE | Android | `B.kt:2` | n/a | y | High | Confirmed |";
  const extra = `# Business logic audit — Shop\n\n${matrix("| BL-01 | B | `B.kt:2` | `B.swift:2` | same cause as SEC-01 | Low | Potential |")}\n${security([sec], 1)}\n\n---\n\n# Business logic audit — Removed code\n\n${matrix("| BL-01 | C | `C.kt:3` | not affected | z | Medium | Potential |")}`;
  const { markdown, added } = appendPass(REPORT, extra);
  assert.deepEqual(added, { Shop: 2, "Removed code": 1 });
  assert.match(markdown, /\| BL-01 \| A \|.*\n\| BL-02 \| B \|/);
  assert.match(markdown, /\| SEC-01 \| NEW \| Storage/);
  assert.match(markdown, /\| Android \| 0 \| 1 \| 0 \| 0 \| 0 \|/);
  const summary = summarizeReport(markdown);
  assert.equal(summary.modules.length, 2);
  assert.equal(summary.modules[0].security?.counts.high, 1);
  assert.equal(summary.score, summary.modules[0].score);
  assert.equal(appendPass(REPORT, "").markdown.trim(), REPORT.trim());
});

test("a second pass is refused for other code, and reads the cut count of the first report", () => {
  assert.equal(cutShortIn(REPORT, "Shop"), 1);
  assert.equal(cutShortIn(REPORT, "Bills"), null);
  assert.match(differentCode(undefined, {} as DiffScope), /missing/);
});

test("evidence for removed code is the part of the diff around the citation, by old or new number", () => {
  const lines = Array.from({ length: 200 }, (_, i) => (i === 100 ? "-900| check()" : `${i + 1}| code ${i}`));
  assert.deepEqual(removedWindow(lines, 900, 900, 2), [98, 99, 100, 101, 102]);
  assert.deepEqual(removedWindow(lines, 10, 11, 1), [8, 9, 10, 11]);
  assert.deepEqual(removedWindow(lines, 5000, 5000, 1), [99, 100, 101]);
  assert.deepEqual(removedWindow(["[… next change …]"], 5, 5, 3), []);
});
