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
  # Phase 3: the read API key and the two database roles' passwords.
  db_name=$(sed -n 's/^POSTGRES_DB=//p' .env | tail -1)
  db_name=${db_name:-kubeshield}
  if ! grep -q '^API_READ_KEY=' .env; then
    printf '\n# Added by env:init for Phase 3: the read API key\nAPI_READ_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
    echo "Added a new API_READ_KEY to .env."
    added=1
  fi
  if ! grep -q '^CORRELATOR_DATABASE_URL=' .env; then
    printf '\n# Added by env:init for Phase 3: the ks_correlator role (npm run db:migrate sets its password)\nCORRELATOR_DATABASE_URL=postgres://ks_correlator:%s@127.0.0.1:5433/%s\n' "$(openssl rand -hex 16)" "$db_name" >> .env
    echo "Added CORRELATOR_DATABASE_URL to .env."
    added=1
  fi
  if ! grep -q '^API_DATABASE_URL=' .env; then
    printf '\n# Added by env:init for Phase 3: the SELECT-only ks_api role (npm run db:migrate sets its password)\nAPI_DATABASE_URL=postgres://ks_api:%s@127.0.0.1:5433/%s\n' "$(openssl rand -hex 16)" "$db_name" >> .env
    echo "Added API_DATABASE_URL to .env."
    added=1
  fi
  # Phase 4: the web app's own role (auth tables only).
  if ! grep -q '^WEB_DATABASE_URL=' .env; then
    printf '\n# Added by env:init for Phase 4: the ks_web role, auth tables only (npm run db:migrate sets its password)\nWEB_DATABASE_URL=postgres://ks_web:%s@127.0.0.1:5433/%s\n' "$(openssl rand -hex 16)" "$db_name" >> .env
    echo "Added WEB_DATABASE_URL to .env."
    added=1
  fi
  # Phase 5: the responder's own role (response requests only).
  if ! grep -q '^RESPONDER_DATABASE_URL=' .env; then
    printf '\n# Added by env:init for Phase 5: the ks_responder role (npm run db:migrate sets its password)\nRESPONDER_DATABASE_URL=postgres://ks_responder:%s@127.0.0.1:5433/%s\n' "$(openssl rand -hex 16)" "$db_name" >> .env
    echo "Added RESPONDER_DATABASE_URL to .env."
    added=1
  fi
  [ "$added" = 1 ] || echo ".env already exists, leaving it alone."
  exit 0
fi

api_key=$(openssl rand -hex 32)
watcher_key=$(openssl rand -hex 32)
db_password=$(openssl rand -hex 16)
read_key=$(openssl rand -hex 32)
correlator_password=$(openssl rand -hex 16)
api_password=$(openssl rand -hex 16)
web_password=$(openssl rand -hex 16)
responder_password=$(openssl rand -hex 16)

# Replace the placeholder values in .env.example.
sed -e "s/replace-with-output-of-openssl-rand-hex-32/${api_key}/" \
    -e "s/replace-with-another-openssl-rand-hex-32/${watcher_key}/" \
    -e "s/replace-with-a-password-you-choose/${db_password}/g" \
    -e "s/replace-with-a-third-openssl-rand-hex-32/${read_key}/" \
    -e "s/replace-with-correlator-password/${correlator_password}/" \
    -e "s/replace-with-api-password/${api_password}/" \
    -e "s/replace-with-web-password/${web_password}/" \
    -e "s/replace-with-responder-password/${responder_password}/" .env.example > .env
chmod 600 .env
echo "Created .env with new API keys and a database password."
