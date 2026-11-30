/**
 * Emails the trend summary (trajectory.json) for one run.
 *
 *   node --experimental-strip-types src/notify.ts <artifacts_dir> [--dry-run]
 *
 * Reads <artifacts_dir>/trajectory.json (and publish.json, for the published
 * report link), sends to MIRROR_AI_NOTIFY_TO (comma-separated), and writes
 * <artifacts_dir>/notify.json plus trend-email.html / .txt.
 */
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sendMail, smtpConfigFromEnv } from "./send-mail.ts";
import { renderEmail } from "./trajectory-email.ts";
import type { Trajectory } from "./trajectory.ts";

export async function main(argv: string[]): Promise<number> {
  const dir = argv[0];
  if (!dir) {
    console.error("usage: notify.ts <artifacts_dir> [--dry-run]");
    return 2;
  }
  const out = (status: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(path.join(dir, "notify.json"), JSON.stringify({ status, ...extra }, null, 2) + "\n");
  const trajectory = JSON.parse(readFileSync(path.join(dir, "trajectory.json"), "utf8")) as Trajectory;
  const publishFile = path.join(dir, "publish.json");
  if (existsSync(publishFile)) {
    const publish = JSON.parse(readFileSync(publishFile, "utf8")) as { reportUrl?: string };
    if (publish.reportUrl) trajectory.reportUrl = publish.reportUrl;
    if (publish.reportUrl?.includes("/parity-report.html") && existsSync(path.join(dir, "trend-report.html"))) trajectory.trendUrl = publish.reportUrl.replace("/parity-report.html", "/trend-report.html");
  }
  const email = renderEmail(trajectory);
  writeFileSync(path.join(dir, "trend-email.html"), email.html);
  writeFileSync(path.join(dir, "trend-email.txt"), `Subject: ${email.subject}\n\n${email.text}`);
  const to = (process.env.MIRROR_AI_NOTIFY_TO ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  console.error(`notify: ${email.subject}`);
  if (argv.includes("--dry-run")) {
    out("dry-run", { subject: email.subject, to });
    return 0;
  }
  if (to.length === 0) {
    out("skipped", { reason: "MIRROR_AI_NOTIFY_TO is not set", subject: email.subject });
    console.error("notify: MIRROR_AI_NOTIFY_TO is not set; no email sent");
    return 0;
  }
  const config = smtpConfigFromEnv();
  if (!config) {
    out("failed", { reason: "MIRROR_AI_SMTP_USER / MIRROR_AI_SMTP_PASS are not set", subject: email.subject, to });
    console.error("notify: MIRROR_AI_SMTP_USER / MIRROR_AI_SMTP_PASS are not set; no email sent");
    return 1;
  }
  try {
    await sendMail({ to, subject: email.subject, html: email.html, text: email.text }, config);
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    out("failed", { reason, subject: email.subject, to });
    console.error(`notify: send failed: ${reason}`);
    return 1;
  }
  out("sent", { subject: email.subject, to, via: `${config.host}:${config.port}` });
  console.error(`notify: sent to ${to.join(", ")}`);
  return 0;
}

// realpath: /tmp and other symlinked paths still count as running this file directly.
const entry = (() => { try { return pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { return ""; } })();
if (import.meta.url === entry) process.exitCode = await main(process.argv.slice(2));
