#!/usr/bin/env bash
# Creates .env from .env.example with freshly generated secrets.
# Safe to run any time: it never overwrites an existing .env. If .env exists
# but lacks a secret added in a later phase, it appends just that one.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

command -v openssl >/dev/null || { echo "openssl is required to generate secrets" >&2; exit 1; }

if [ -e .env ]; then
  added=0
  if ! grep -q '^INGEST_WATCHER_KEY=' .env; then
    printf '\n# Added by env:init for Phase 2: the k8s watcher'"'"'s own API key\nINGEST_WATCHER_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
    echo "Added a new INGEST_WATCHER_KEY to .env."
    added=1
  fi
  [ "$added" = 1 ] || echo ".env already exists, leaving it alone."
  exit 0
fi

api_key=$(openssl rand -hex 32)
watcher_key=$(openssl rand -hex 32)
db_password=$(openssl rand -hex 16)

# Replace the placeholder values in .env.example.
sed -e "s/replace-with-output-of-openssl-rand-hex-32/${api_key}/" \
    -e "s/replace-with-another-openssl-rand-hex-32/${watcher_key}/" \
    -e "s/replace-with-a-password-you-choose/${db_password}/g" .env.example > .env
chmod 600 .env
echo "Created .env with new API keys and a database password."
