import assert from "node:assert/strict";
import test from "node:test";
import type { JudgeFn, Judgement } from "../src/logic-judge.ts";
import { adjustSecurityCounts, cellsOf, keepEarlierWording, refreshLines, type WordingLink } from "../src/same-wording.ts";

const HEAD = "| ID | Business Area | Android Behavior | iOS Behavior | Business Impact | Severity | Confidence |\n|---|---|---|---|---|---|---|";

const EARLIER = `# Business logic audit — Pay
### 1. Business Logic Difference Matrix
${HEAD}
| BL-04 | Due date source | Uses dueDate (\`app/Pay.kt:10\`) | Uses nextPayment (\`Pay.swift:20\`) | Customers see different due dates. | High | Confirmed |
| BL-07 | Retry limit on OTP | Three retries (\`app/Otp.kt:5\`) | Five retries (\`Otp.swift:9\`) | Lockout differs. | Medium | Potential |`;

const NOW = `# Business logic audit — Pay
### 1. Business Logic Difference Matrix
${HEAD}
| BL-01 | Due date source of truth | Android takes dueDate (\`app/Pay.kt:14\`) | iOS prefers nextPayment (\`Pay.swift:22\`) | Dates shown differ between apps. | Medium | Confirmed |
| BL-02 | OTP attempts before lock | 3 attempts (\`app/Otp.kt:6\`) | 5 attempts (\`Otp.swift:9\`) | Users are locked out at different points. | Medium | Confirmed |`;

const earlier = () => EARLIER;
const ref = (id: string) => ({ folder: "Prev", section: "Pay", id });
const row = (markdown: string, id: string) => cellsOf(markdown.split("\n").find((line) => line.startsWith(`| ${id} `))!);

test("an old problem keeps the earlier row whole: heading, description, severity and confidence", async () => {
  const links: WordingLink[] = [{ section: "Pay", id: "BL-01", earlier: ref("BL-04") }];
  const { markdown, kept, regraded } = await keepEarlierWording(NOW, earlier, links, null, true);
  assert.equal(kept.length, 1);
  assert.equal(regraded, 1);
  const cells = row(markdown, "BL-01");
  assert.equal(cells[0], "BL-01"); // this run's ID
  assert.equal(cells[1], "Due date source"); // earlier heading
  assert.equal(cells[4], "Customers see different due dates."); // earlier description
  assert.equal(cells[5], "High"); // earlier severity (this run said Medium)
  assert.equal(cells[6], "Confirmed");
  assert.match(cells[2], /app\/Pay\.kt:14/); // citation moved to the current line
  assert.match(cells[3], /Pay\.swift:22/);
});

test("MIRROR_AI_KEEP_EARLIER_SEVERITY=off: only heading and description move, severity stays as found now", async () => {
  const links: WordingLink[] = [{ section: "Pay", id: "BL-01", earlier: ref("BL-04") }];
  const { markdown, kept, regraded } = await keepEarlierWording(NOW, earlier, links, null, false);
  assert.equal(kept.length, 1);
  assert.equal(regraded, 0);
  const cells = row(markdown, "BL-01");
  assert.equal(cells[0], "BL-01"); // this run's ID
  assert.equal(cells[1], "Due date source"); // earlier heading
  assert.equal(cells[4], "Customers see different due dates."); // earlier description
  assert.equal(cells[5], "Medium"); // severity as found now
  assert.match(cells[2], /app\/Pay\.kt:14/); // citation moved to the current line
  assert.match(cells[3], /Pay\.swift:22/);
});

test("a loose match is reworded only when the logic check confirms it is the same problem", async () => {
  const links: WordingLink[] = [{ section: "Pay", id: "BL-02", earlier: ref("BL-07") }];
  const unchanged = await keepEarlierWording(NOW, earlier, links, async () => new Map());
  assert.equal(unchanged.kept.length, 0);
  assert.equal(unchanged.unconfirmed, 1);
  assert.equal(row(unchanged.markdown, "BL-02")[1], "OTP attempts before lock");

  const asked: string[] = [];
  const judge: JudgeFn = async (items) => {
    asked.push(...items.map((item) => item.key));
    return new Map<string, Judgement>(items.map((item) => [item.key, { key: item.key, verdict: "existed", previous: item.candidates[0].ref, logicNow: "", reason: "" }]));
  };
  const confirmed = await keepEarlierWording(NOW, earlier, links, judge);
  assert.deepEqual(asked, ["Pay BL-02"]);
  assert.equal(row(confirmed.markdown, "BL-02")[1], "Retry limit on OTP");
});

test("a problem already confirmed by the logic check (seen before) is reworded without asking again", async () => {
  const links: WordingLink[] = [{ section: "Pay", id: "BL-02", earlier: ref("BL-07"), verified: true }];
  const { markdown } = await keepEarlierWording(NOW, earlier, links, async () => {
    throw new Error("should not be asked");
  });
  assert.equal(row(markdown, "BL-02")[1], "Retry limit on OTP");
});

test("rows from a table with other columns are left alone", async () => {
  const other = EARLIER.replace("| ID | Business Area |", "| ID | Area |");
  const { kept } = await keepEarlierWording(NOW, () => other, [{ section: "Pay", id: "BL-01", earlier: ref("BL-04") }], null);
  assert.equal(kept.length, 0);
});

test("citations move to the current line of the same file", () => {
  assert.equal(refreshLines("See `a/B.kt:3-5` and `C.swift:9`", ["x `a/B.kt:7-9`", "y `other/C.swift:12`"]), "See `a/B.kt:7-9` and `C.swift:12`");
});

test("when the trend paired the wrong earlier row, the logic check's pick is used instead", async () => {
  // The trend paired BL-02 (OTP) with BL-04 (due dates); the judge sees both and names BL-07.
  const links: WordingLink[] = [{ section: "Pay", id: "BL-02", earlier: ref("BL-04") }];
  const seen: string[][] = [];
  const judge: JudgeFn = async (items) => {
    seen.push(items[0].candidates.map((candidate) => candidate.ref));
    return new Map<string, Judgement>([[items[0].key, { key: items[0].key, verdict: "existed", previous: "Prev · Pay BL-07", logicNow: "", reason: "" }]]);
  };
  const { markdown } = await keepEarlierWording(NOW, earlier, links, judge);
  assert.ok(seen[0].includes("Prev · Pay BL-04") && seen[0].includes("Prev · Pay BL-07"));
  assert.equal(row(markdown, "BL-02")[1], "Retry limit on OTP");
});

test("a pick the judge was not offered is ignored", async () => {
  const links: WordingLink[] = [{ section: "Pay", id: "BL-02", earlier: ref("BL-07") }];
  const judge: JudgeFn = async (items) => new Map([[items[0].key, { key: items[0].key, verdict: "existed" as const, previous: "Prev · Pay BL-99", logicNow: "", reason: "" }]]);
  const { markdown, unconfirmed } = await keepEarlierWording(NOW, earlier, links, judge);
  assert.equal(unconfirmed, 1);
  assert.equal(row(markdown, "BL-02")[1], "OTP attempts before lock");
});

const SEC_HEAD = "| ID | Rule | Domain | MASVS | Platform | Android Behavior | iOS Behavior | Impact | Severity | Confidence |\n|---|---|---|---|---|---|---|---|---|---|";
const secReport = (severity: string, android: number[], ios: number[]) => `# Business logic audit — Pay
### 4. Security Analysis
#### Counts

| Platform | Critical | High | Medium | Low | Info |
|---|---|---|---|---|---|
| Android | ${android.join(" | ")} |
| iOS | ${ios.join(" | ")} |

#### Security findings

${SEC_HEAD}
| SEC-01 | SR-AUTH-001 | Authentication and session | MASVS-AUTH | Android | No server logout (\`app/Session.kt:4\`) | Calls logout (\`Session.swift:8\`) | Token stays valid. | ${severity} | Runtime |`;

test("a security row keeps its earlier severity and the module's Counts table follows it", async () => {
  const earlierSec = secReport("Medium", [0, 0, 1, 0, 0], [0, 0, 0, 0, 0]);
  const nowSec = secReport("High", [0, 1, 0, 0, 0], [0, 0, 0, 0, 0]);
  const { markdown } = await keepEarlierWording(nowSec, () => earlierSec, [{ section: "Pay", id: "SEC-01", earlier: ref("SEC-01"), verified: true }], null, true);
  assert.equal(row(markdown, "SEC-01")[8], "Medium");
  assert.match(markdown, /\| Android \| 0 \| 0 \| 1 \| 0 \| 0 \|/);
  assert.match(markdown, /\| iOS \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
});

test("Counts tables of other modules and unchanged rows are left alone", () => {
  const text = secReport("High", [0, 1, 0, 0, 0], [0, 0, 0, 0, 0]);
  assert.equal(adjustSecurityCounts(text, [{ section: "Other", from: { severity: "High", platform: "Android" }, to: { severity: "Low", platform: "Android" } }]), text);
  assert.equal(adjustSecurityCounts(text, [{ section: "Pay", from: { severity: "High", platform: "Android" }, to: { severity: "High", platform: "Android" } }]), text);
});
