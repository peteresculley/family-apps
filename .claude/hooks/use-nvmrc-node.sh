#!/usr/bin/env bash
# SessionStart hook: put the Node version from .nvmrc on PATH for every Bash command in this session.
cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] || exit 0
. "$NVM_DIR/nvm.sh"
nvm use --silent >/dev/null || { nvm install >/dev/null && nvm use --silent >/dev/null; } || exit 0
[ -n "$CLAUDE_ENV_FILE" ] && echo "export PATH=\"$(dirname "$(nvm which current)"):\$PATH\"" >> "$CLAUDE_ENV_FILE"
exit 0
