import assert from "node:assert/strict";
import { test } from "node:test";
import { findHardcodedCopy, hardcodedCopySection } from "../src/hardcoded-copy.ts";

const src = (relativePath: string, text: string) => ({ relativePath, text, lower: text.toLowerCase() });

test("finds Swift button and title literals with exact lines, skipping keys, logs and previews", () => {
  const text = [
    'Button("Pay now") { pay() }', // 1
    'Text(NSLocalizedString("PAY_TITLE", comment: ""))', // 2 localized: skip
    'print("Debug only")', // 3 log: skip
    '.navigationTitle("Payments")', // 4
    'Text("PAY_NOW_CTA")', // 5 key-shaped: skip
    '#Preview {', // 6
    '  Button("Sample") {}', // 7 preview: skip
    '}',
    'struct Other: View {', // 9 preview ends
    '  var body: some View { Text("Done") }', // 10
    '}',
  ].join("\n");
  const hits = findHardcodedCopy("iOS", [src("App/PayView.swift", text)]);
  assert.deepEqual(
    hits.map((hit) => [hit.text, hit.line, hit.type]),
    [["Pay now", 1, "button"], ["Payments", 4, "title"], ["Done", 10, "text"]],
  );
});

test("finds Kotlin literals but not stringResource or @Preview sample data", () => {
  const text = [
    "@Composable fun PayScreen() {", // 1
    '  Text(text = "Pay now")', // 2
    "  Text(stringResource(R.string.pay))", // 3 skip
    '  Log.d("Pay", "clicked")', // 4 skip
    "}",
    "@Preview", // 6
    "@Composable fun PayScreenPreview() {", // 7
    '  Text("Sample plan")', // 8 skip
    "}",
  ].join("\n");
  const hits = findHardcodedCopy("Android", [src("feature/PayScreen.kt", text)]);
  assert.deepEqual(hits.map((hit) => [hit.text, hit.line]), [["Pay now", 2]]);
});

test("the section joins the same literal on both platforms into one Both row", () => {
  const android = findHardcodedCopy("Android", [src("a/Pay.kt", 'fun x() { Text("Pay now") }')]);
  const ios = findHardcodedCopy("iOS", [src("i/Pay.swift", 'Button("Pay Now") {}\nText("Only iOS")')]);
  const section = hardcodedCopySection(android, ios);
  assert.match(section, /^### Hard-coded copy on buttons and labels/);
  assert.match(section, /\| "Pay now" \| "Pay Now" \| Both \| `a\/Pay\.kt:1`; `i\/Pay\.swift:1` \|/);
  assert.match(section, /\| — \| "Only iOS" \| iOS \|/);
  assert.match(section, /Android only 0, iOS only 1, both 1/);
});

test("the section says so when nothing is hard-coded", () => {
  assert.match(hardcodedCopySection([], []), /No hard-coded user-visible copy was found/);
});

test("strings in previews are never reported, on Android and iOS", () => {
  const android = [
    'package app.pay',
    '@Composable fun PayScreen() {',
    '  Text("Pay now")', // 3: real UI, reported
    '}',
    '@PreviewLightDark',
    '@Composable private fun PayScreenLight() {',
    '  Text("Preview only A")',
    '}',
    '@DevicePreviews',
    '@Composable fun PayScreenDevices() { Text("Preview only B") }',
    'class BillPreviewProvider : PreviewParameterProvider<String> {',
    '  override val values = sequenceOf("Preview only C")',
    '  fun label() = Text("Preview only D")',
    '}',
    'private val previewBill = Bill(',
    '  title = "Preview only E",',
    ')',
    '@Composable fun Footer() { Text("Contact us") }', // 18: real UI, reported
  ].join("\n");
  const ios = [
    'struct PayView: View {',
    '  var body: some View { Text("Pay now") }', // 2: real UI, reported
    '}',
    'extension Bill {',
    '  static let preview = Bill(',
    '    title: "Preview only F"',
    '  )',
    '  var label: String { Text("Real label") }', // 8: real UI, reported
    '}',
    '#Preview {',
    '  Text("Preview only G")',
    '}',
    'struct PayView_Previews: PreviewProvider {',
    '  static var previews: some View { Text("Preview only H") }',
    '}',
  ].join("\n");
  const a = findHardcodedCopy("Android", [{ relativePath: "feature/pay/PayScreen.kt", text: android } as never]);
  const i = findHardcodedCopy("iOS", [{ relativePath: "Modules/Pay/PayView.swift", text: ios } as never]);
  assert.deepEqual(a.map((hit) => `${hit.line}:${hit.text}`), ["3:Pay now", "18:Contact us"]);
  assert.deepEqual(i.map((hit) => `${hit.line}:${hit.text}`), ["2:Pay now", "8:Real label"]);
  // Whole preview files are skipped.
  assert.equal(findHardcodedCopy("Android", [{ relativePath: "feature/pay/preview/PayPreviews.kt", text: 'Text("Sample")' } as never]).length, 0);
  assert.equal(findHardcodedCopy("iOS", [{ relativePath: "Modules/Pay/PayView+Previews.swift", text: 'Text("Sample")' } as never]).length, 0);
});

test("MIRROR_AI_HARDCODED_COPY=off turns the hard-coded strings check off", async () => {
  const { hardcodedCopyEnabled } = await import("../src/budget-audit.ts");
  const before = process.env.MIRROR_AI_HARDCODED_COPY;
  delete process.env.MIRROR_AI_HARDCODED_COPY;
  assert.equal(hardcodedCopyEnabled(), true);
  process.env.MIRROR_AI_HARDCODED_COPY = "off";
  assert.equal(hardcodedCopyEnabled(), false);
  if (before === undefined) delete process.env.MIRROR_AI_HARDCODED_COPY;
  else process.env.MIRROR_AI_HARDCODED_COPY = before;
});
