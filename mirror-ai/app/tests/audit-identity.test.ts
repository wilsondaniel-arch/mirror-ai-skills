import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AuditRequest } from "../src/audit.ts";
import { reportIdentity } from "../src/audit.ts";
import { reportKey } from "../src/report-store.ts";

const tmp = mkdtempSync(path.join(os.tmpdir(), "mirror-identity-"));
const request = { androidPath: tmp, iosPath: tmp, rows: [], defs: [], projectRoot: tmp, mode: "module" } as unknown as AuditRequest;
const def = { id: "pay", label: "Pay", keywords: [] } as never;
const pass = { id: "logic", title: "Business logic", spec: "spec", firstHeading: "### 1.", publishes: "" };

test("turning the hard-coded strings check off never changes HOW Claude is called", () => {
  const before = process.env.MIRROR_AI_HARDCODED_COPY;
  try {
    delete process.env.MIRROR_AI_HARDCODED_COPY;
    const on = reportIdentity(request, def, pass, "budget");
    process.env.MIRROR_AI_HARDCODED_COPY = "off";
    const off = reportIdentity(request, def, pass, "budget");
    // runner picks the call path (budget / cli / cursor / api): it must stay "budget".
    assert.equal(off.runner, "budget");
    assert.equal(on.runner, "budget");
    // ...but a section saved with the check on is never reused with it off.
    assert.notEqual(reportKey(off), reportKey(on));
  } finally {
    if (before === undefined) delete process.env.MIRROR_AI_HARDCODED_COPY;
    else process.env.MIRROR_AI_HARDCODED_COPY = before;
  }
});
