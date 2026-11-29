#!/usr/bin/env bash
# Deploy the pushed main branch to the server and rebuild the containers.
#   deploy/deploy.sh
# Needs git, bash and ssh (Linux, macOS, or Git Bash on Windows) and an SSH host alias `netcup` (in ~/.ssh/config)
# that logs in to the server. Override with DEPLOY_HOST / DEPLOY_DIR if needed.
#
# It only deploys a clean checkout of main that matches origin/main, so nobody rolls the live site back
# to older code by deploying from a checkout that hasn't pulled the latest push.
# What it copies is the commit itself (git archive), not the local files: never the local dev DB in server/data/,
# uncommitted edits or mobile/ / .claude/. Files deleted from the repo stay on the server (harmless).
# The server's data/ and deploy/.env are not tracked, so they are never touched.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${DEPLOY_HOST:-netcup}
DIR=${DEPLOY_DIR:-/opt/apps/messages}

die() { echo "deploy: $*" >&2; exit 1; }

[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "not on main"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "uncommitted changes; commit (and push) first"
git fetch --quiet origin main
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse origin/main)
if [ "$LOCAL" != "$REMOTE" ]; then
  if git merge-base --is-ancestor HEAD origin/main; then
    die "behind origin/main; run: git pull --rebase"
  elif git merge-base --is-ancestor origin/main HEAD; then
    die "local commits not pushed; run: git push"
  else
    die "main and origin/main have diverged; run: git pull --rebase, test, then git push"
  fi
fi

echo "Deploying $(git log -1 --format='%h %s') to $HOST:$DIR"
git archive --format=tar HEAD -- . ':!mobile' ':!.claude' | ssh "$HOST" "tar -x --no-same-owner -C '$DIR'"
ssh "$HOST" "cd '$DIR/deploy' && docker compose up -d --build"
echo "Deployed $(git rev-parse --short HEAD)."
