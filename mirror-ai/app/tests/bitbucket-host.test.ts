import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { repoWebUrl } from "../src/run-meta.ts";

test("report links use bitbucket.org even when the clone used ssh.bitbucket.org", () => {
  assert.equal(repoWebUrl("git@ssh.bitbucket.org:paytmteam/lla-superapp-android.git"), "https://bitbucket.org/paytmteam/lla-superapp-android");
  assert.equal(repoWebUrl("git@bitbucket.org:paytmteam/lla-superapp-ios.git"), "https://bitbucket.org/paytmteam/lla-superapp-ios");
  assert.equal(repoWebUrl("git@altssh.bitbucket.org:paytmteam/x.git"), "https://bitbucket.org/paytmteam/x");
});

test("pipeline scripts reach Bitbucket over ssh.bitbucket.org (bitbucket.org no longer accepts SSH)", () => {
  for (const file of ["scripts/ark-publish.sh", "scripts/ark-notify.sh", "scripts/ark-audit.sh", "scripts/ark-jira.sh"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /git@bitbucket\.org:/, file);
    assert.match(text, /git@ssh\.bitbucket\.org:paytmteam\/superapp-workspace\.git/, file);
  }
});
