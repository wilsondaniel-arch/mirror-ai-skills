#!/usr/bin/env bash
# Scores how the app moved since the last check and emails the summary.
#
#   ark-notify.sh <artifacts_dir>
#
# Runs after ark-publish.sh: reads publish.json for the published run folder,
# sparse-clones reports/<app>/ from the reports branch (every earlier run's
# summary.json + run.json), writes <artifacts_dir>/trajectory.json, then sends
# the trend email (src/notify.ts) to MIRROR_AI_NOTIFY_TO.
#
# Environment:
#   MIRROR_AI_NOTIFY_TO                    recipients, comma-separated
#   MIRROR_AI_SMTP_USER / MIRROR_AI_SMTP_PASS (+ _HOST, _PORT, MIRROR_AI_MAIL_FROM)
#   MIRROR_AI_ANDROID_PATH / MIRROR_AI_IOS_PATH  app repos, to see which files changed between commits
#   MIRROR_AI_REPORTS_REPO, MIRROR_AI_REPORTS_BRANCH   as for ark-publish.sh
set -euo pipefail

ART="$(cd "${1:?usage: ark-notify.sh <artifacts_dir>}" && pwd)"
APP="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${MIRROR_AI_REPORTS_REPO:-git@ssh.bitbucket.org:paytmteam/superapp-workspace.git}"

for f in summary.json run.json; do
  [ -f "$ART/$f" ] || { echo "ark-notify: $ART/$f is missing" >&2; exit 1; }
done
json() { node -e 'try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]];process.stdout.write(v==null?"":String(v))}catch{}' "$1" "$2"; }

APP_ID="$(json "$ART/publish.json" app)"
DEST="$(json "$ART/publish.json" folder)"
BRANCH="$(json "$ART/publish.json" branch)"
[ -n "$APP_ID" ] || APP_ID="$(node --experimental-strip-types -e 'const {appIdForMarket}=await import(process.argv[1]+"/src/run-meta.ts");const r=JSON.parse(require("node:fs").readFileSync(process.argv[2],"utf8"));process.stdout.write(appIdForMarket(r.market||r.app||""))' "$APP" "$ART/run.json")"
BRANCH="${BRANCH:-${MIRROR_AI_REPORTS_BRANCH:-mirror-ai-reports}}"

# A new-code audit has no trend to score: say so and stop (the stage is then "skipped", not failed).
if node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.diff&&(r.diff.android?.base||r.diff.ios?.base)?0:1)' "$ART/run.json" 2>/dev/null; then
  node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({status:"skipped",reason:"new-code audit: the trend email covers whole-code audits only",subject:""},null,2)+"\n")' "$ART/notify.json"
  echo "notify: skipped (new-code audit)"
  exit 0
fi

# ark-publish.sh already wrote trajectory.json (and trend-report.html) when it ran: reuse it,
# so the email and the published trend report agree.
if [ ! -f "$ART/trajectory.json" ]; then
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
  HISTORY="$WORK/empty"
  mkdir -p "$HISTORY"
  # Only each run's summary.json + run.json: the HTML/PDF reports and the README.html
  # bundle are large, and fetching them is slow and has dropped connections.
  if git clone --quiet --filter=blob:none --no-checkout --depth 1 --branch "$BRANCH" "$REPO" "$WORK/repo" 2>"$WORK/clone.err" \
    && git -C "$WORK/repo" sparse-checkout set --no-cone "/reports/$APP_ID/*/summary.json" "/reports/$APP_ID/*/run.json" \
    && git -C "$WORK/repo" checkout --quiet "$BRANCH" 2>>"$WORK/clone.err"; then
    [ -d "$WORK/repo/reports/$APP_ID" ] && HISTORY="$WORK/repo/reports/$APP_ID"
  else
    echo "ark-notify: could not clone $BRANCH ($(tail -1 "$WORK/clone.err")); treating this as a first check" >&2
  fi

  # The published copy of this run (final folder name, Jira key) when publish ran; else the artifacts.
  CURRENT="$ART"
  if [ -n "$DEST" ] && [ -f "$WORK/repo/$DEST/run.json" ]; then CURRENT="$WORK/repo/$DEST"; fi

  # Ark workspace name: an explicit env var, else /workspace/<name>/<session> from WORKSPACE_ROOT.
  WS="${MIRROR_AI_WORKSPACE:-${ARK_WORKSPACE:-${ARK_WORKSPACE_NAME:-}}}"
  if [ -z "$WS" ] && [ -n "${WORKSPACE_ROOT:-}" ]; then
    WS="$(basename "$(dirname "$WORKSPACE_ROOT")")"
    case "$WS" in ""|/|.|workspace|workspaces|tmp|home|root) WS="" ;; esac
  fi

  node --experimental-strip-types "$APP/src/trajectory.ts" \
    --current "$CURRENT" --history "$HISTORY" --workspace "$WS" \
    --android-repo "${MIRROR_AI_ANDROID_PATH:-}" --ios-repo "${MIRROR_AI_IOS_PATH:-}" \
    --modules-index "$ART/modules-index.json" --out "$ART/trajectory.json"

fi

node --experimental-strip-types "$APP/src/notify.ts" "$ART"
