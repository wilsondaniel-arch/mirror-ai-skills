import assert from "node:assert/strict";
import test from "node:test";
import { scrubCommits } from "../src/no-commit.ts";

test("scrubCommits removes commit hashes but keeps branches and other text", () => {
  assert.equal(scrubCommits("| **Android** | `caribbean/release/sprint-21` @ `5645efb` |"), "| **Android** | `caribbean/release/sprint-21` |");
  assert.equal(scrubCommits("- Android checkout: branch `dev` @ `5645efbaf06c91b1e6e6d52f2bc8d66ca492750f`."), "- Android checkout: branch `dev`.");
  assert.equal(scrubCommits("Audited at commit 162a5ff37c on iOS."), "Audited at commit on iOS.");
  assert.equal(scrubCommits("sha: 5645efbaf0"), "sha");
  assert.equal(scrubCommits("full 5645efbaf06c91b1e6e6d52f2bc8d66ca492750f here"), "full  here");
  const keep = "Timeout of 30 minutes, color #ffffff, BL-01, `LogoutSession.kt:86-91`, user@example.com, cafe";
  assert.equal(scrubCommits(keep), keep);
});
