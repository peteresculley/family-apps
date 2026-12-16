#!/usr/bin/env bash
# Deploy the pushed main branch to Cloudflare.
#   deploy/deploy.sh
# Needs git, bash and Node 22 (Linux, macOS, or Git Bash on Windows), and Wrangler logged in to the family's Cloudflare
# account (npx wrangler login).
#
# It only deploys a clean checkout of main that matches origin/main, so nobody rolls the live site back
# to older code by deploying from a checkout that hasn't pulled the latest push.
# The data (Durable Object, R2 bucket) and the secrets are not part of a deploy, so they are never touched.
set -euo pipefail
cd "$(dirname "$0")/.."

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

[ -z "$(git ls-files --others --exclude-standard web worker server)" ] || die "files not in git in web/, worker/ or server/; commit or remove them"

echo "Deploying $(git log -1 --format='%h %s')"
npm ci --no-audit --no-fund
npm run build
npm run deploy -w worker -- --message "$(git log -1 --format='%h %s' | cut -c1-100)"
echo "Deployed $(git rev-parse --short HEAD)."
