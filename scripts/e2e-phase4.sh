#!/usr/bin/env bash
# End-to-end check of Phase 4 against the real kind cluster and the whole stack:
#   simulator -> ingest -> Redis -> worker -> Postgres -> correlator -> read API -> web app -> browser
#
# From a clean state (its OWN database kubeshield_e2e4, stream prefix e2e4:, ports ingest
# 4013, API 4113, web 3100) it:
#   1. builds the web app for production and checks the client bundle for the API key (drill 10);
#   2. starts ingest, worker, k8s watcher, correlator, read API and the web app;
#   3. runs the Phase 1 to 3 scenarios against the real demo pods (Phase 3 ones in past
#      windows of event time), plus hostile-cmdline for drill 9;
#   4. creates test users with users:create --password-stdin (a random password);
#   5. runs the Playwright suite (apps/web/tests/e2e): landing, sign-in/out, lockout (drill 1,
#      with a 1-minute window), roles (drills 2, 4), Origin (drill 5), next (drill 6), cookie
#      reuse (drill 3), every page in both themes, graph keyboard, polling, the API going
#      down and back (drill 7), hostile text (drill 9), keyboard reachability; every test
#      fails on a CSP violation or a browser request to the API port;
#   6. restarts the web app with a wrong API_READ_KEY (drill 8);
#   7. checks the security headers on every kind of response.
# Screenshots of the four main screens are saved for the visual check (path printed at the
# end). KEEP=1 keeps the database and streams.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

E2E_DB=kubeshield_e2e4
E2E_PORT=4013
E2E_API_PORT=4113
E2E_WEB_PORT=3100
E2E_PREFIX="e2e4:"
QUIET=20
POLL=5
LOG_DIR=$(mktemp -d)
SHOTS=$(mktemp -d -t kubeshield-shots-XXXX)
RESULT=1
declare -A PIDS=()

step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }

fail() {
  echo "E2E PHASE 4 FAILED: $*" >&2
  for f in "$LOG_DIR"/*.log; do
    [ -e "$f" ] && { echo "--- last lines of $f" >&2; tail -n 15 "$f" >&2; }
  done
  exit 1
}

stop() { # name: SIGTERM, then force after 15 s
  local pid=${PIDS[$1]:-}
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
  unset "PIDS[$1]"
}

port_pid() { ss -ltnpH "sport = :$1" | grep -oP 'pid=\K[0-9]+' | head -1 || true; } # nothing listening is not an error
stop_port() { # port: whatever listens there (processes started by the Playwright drill)
  local pid
  pid=$(port_pid "$1")
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
}

cleanup() {
  for name in "${!PIDS[@]}"; do stop "$name"; done
  stop_port "$E2E_API_PORT"
  stop_port "$E2E_WEB_PORT"
  if [ "${KEEP:-0}" != 1 ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
    admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)" >/dev/null 2>&1 || true
    redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" 2>/dev/null | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null 2>&1 || true
  fi
  if [ "$RESULT" = 0 ]; then rm -rf "$LOG_DIR"; else echo "logs kept in $LOG_DIR" >&2; fi
}
trap cleanup EXIT

if ! command -v node >/dev/null && [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null
fi
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac

step "Checking tools"
for tool in node npm npx docker kind kubectl psql redis-cli jq curl openssl ss; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
ok "node $(node --version), playwright $(npx --no-install playwright --version 2>/dev/null | cut -d' ' -f2)"

step "Preparing the project, Redis, Postgres and the cluster"
[ -d node_modules ] || npm ci --silent
bash scripts/init-env.sh >/dev/null
set -a; . ./.env; set +a
for v in CORRELATOR_DATABASE_URL API_DATABASE_URL API_READ_KEY WEB_DATABASE_URL; do
  [ -n "${!v:-}" ] || fail "$v is not set in .env (run npm run env:init)"
done
docker compose up -d --wait >/dev/null 2>&1 || fail "docker compose could not bring Redis and Postgres up healthy"
bash scripts/k8s-up.sh >"$LOG_DIR/k8s-up.log" 2>&1 || fail "npm run k8s:up failed"
ok "redis and postgres healthy; cluster up, demo workloads Ready"

admin() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -tAq "$@"; }
db() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d "$E2E_DB" -v ON_ERROR_STOP=1 -tAq "$@"; }
k() { kubectl --context kind-kubeshield "$@"; }
assert_eq() { # description, expected, actual
  [ "$2" = "$3" ] || fail "$1: expected '$2' but got '$3'"
  ok "$1 = $3"
}

step "Starting from a clean state"
for p in $E2E_PORT $E2E_API_PORT $E2E_WEB_PORT; do
  if (exec 3<>/dev/tcp/127.0.0.1/"$p") 2>/dev/null; then fail "port $p is already in use"; fi
done
admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)"
admin -c "CREATE DATABASE ${E2E_DB}"
redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null
export DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5433/${E2E_DB}"
export CORRELATOR_DATABASE_URL="${CORRELATOR_DATABASE_URL%/*}/${E2E_DB}"
export API_DATABASE_URL="${API_DATABASE_URL%/*}/${E2E_DB}"
export WEB_DATABASE_URL="${WEB_DATABASE_URL%/*}/${E2E_DB}"
export STREAM_PREFIX="$E2E_PREFIX" INGEST_PORT="$E2E_PORT" INGEST_HOST=127.0.0.1 INGEST_URL="http://127.0.0.1:${E2E_PORT}"
export API_HOST=127.0.0.1 API_PORT="$E2E_API_PORT"
export WEB_HOST=127.0.0.1 WEB_PORT="$E2E_WEB_PORT" WEB_ORIGIN="http://127.0.0.1:${E2E_WEB_PORT}" WEB_API_URL="http://127.0.0.1:${E2E_API_PORT}"
export INCIDENTS_POLL_SECONDS="$POLL" LOGIN_WINDOW_MINUTES=1 LOGIN_MAX_FAILURES=5
export INCIDENT_QUIET_SECONDS="$QUIET" CORRELATOR_POLL_MS=500 WORKER_BACKFILL_INTERVAL_MS=5000
npm run -s db:migrate >"$LOG_DIR/migrate.log" 2>&1 || fail "migrations failed"
ok "fresh database ${E2E_DB} with every migration"

step "Building the web app for production; drill 10: the key is not in the client bundle"
env -u NODE_ENV npm run -s web:build >"$LOG_DIR/build.log" 2>&1 || fail "next build failed"
[ -d apps/web/.next/static ] || fail "no client bundle at apps/web/.next/static"
if grep -rqF -- "$API_READ_KEY" apps/web/.next/static; then fail "the API key's value is in the client bundle"; fi
if grep -rqE 'API_READ_KEY|WEB_API_URL|x-api-key|:4100' apps/web/.next/static; then fail "API settings are named in the client bundle"; fi
ok "searched $(find apps/web/.next/static -type f | wc -l) client files: no key value, no API_READ_KEY / WEB_API_URL / x-api-key / :4100"
grep -E '^(├|└|┌).* /app' "$LOG_DIR/build.log" | sed 's/^/   | /'
grep -E 'ƒ /app/incidents$' "$LOG_DIR/build.log" | grep -q . || fail "the incidents page is not dynamic"
ok "the signed-in pages are dynamic (ƒ): nothing is cached between users"

start() { # name log command...
  local name=$1 log=$2; shift 2
  "$@" >"$LOG_DIR/$log.log" 2>&1 &
  PIDS[$name]=$!
}
wait_log() { # file pattern seconds
  for _ in $(seq 1 $(($3 * 4))); do grep -q "$2" "$LOG_DIR/$1" && return 0; sleep 0.25; done
  return 1
}
API_START_CMD="cd '$PWD' && setsid nohup node --env-file=.env --import tsx services/api/src/main.ts >>'$LOG_DIR/api-restarted.log' 2>&1 < /dev/null & for i in \$(seq 1 60); do curl -s -o /dev/null 'http://127.0.0.1:${E2E_API_PORT}/healthz' && exit 0; sleep 0.25; done; exit 1"

step "Starting ingest, worker, k8s watcher, correlator, read API and the web app"
start ingest ingest node --env-file=.env --import tsx services/ingest/src/server.ts
start worker worker node --env-file=.env --import tsx services/worker/src/main.ts
start watcher watcher node --env-file=.env --import tsx services/k8s-watcher/src/main.ts
start correlator correlator node --env-file=.env --import tsx services/correlator/src/main.ts
bash -c "$API_START_CMD" || fail "api did not start"
start web web env NODE_ENV=production node --env-file=.env --import tsx apps/web/server.ts
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null || fail "ingest did not become ready"
wait_log worker.log '"msg":"rules loaded"' 15 || fail "worker did not load the rules"
wait_log correlator.log '"msg":"correlator started (holding the lock)"' 15 || fail "correlator did not start"
wait_log web.log 'listening on http://127.0.0.1:3100 (production)' 30 || fail "web app did not start"
for _ in $(seq 1 120); do
  [ "$(db -c "SELECT count(*) FROM workloads WHERE namespace IN ('payments','batch','legacy') AND deleted_at IS NULL")" -ge 3 ] && break
  sleep 0.5
done
ok "all six running; the watcher knows the demo pods"

settle() {
  local last=-1 same=0 n pending
  for _ in $(seq 1 120); do
    n=$(db -c "SELECT count(*) FROM detections")
    pending=$(db -c "SELECT count(*) FROM detections d WHERE NOT EXISTS (SELECT 1 FROM detection_outcomes o WHERE o.detection_id = d.detection_id)")
    if [ "$pending" = 0 ] && [ "$n" = "$last" ]; then same=$((same + 1)); [ "$same" -ge 3 ] && return 0; else same=0; fi
    last=$n
    sleep 0.5
  done
  fail "the correlator did not settle (pending detections: $pending)"
}
pod_of() { k get pod -n "$1" -l "app=$2" -o jsonpath='{.items[0].metadata.name}'; }
PAYMENTS="payments/$(pod_of payments payments)"
BATCH="batch/$(pod_of batch legacy-batch)"
CACHE="legacy/$(pod_of legacy old-cache)"
[ "$PAYMENTS" != "payments/" ] && [ "$BATCH" != "batch/" ] && [ "$CACHE" != "legacy/" ] || fail "demo pods not found in the cluster"
SIM="node --env-file=.env --import tsx tools/simulator/src/cli.ts --target $INGEST_URL"
sim() { local name=$1; shift; $SIM "$@" >"$LOG_DIR/sim-$name.log" 2>&1 || fail "simulator $name failed"; }
BASE=$(date -u -d "-3 hours" +%Y-%m-%dT%H:%M:00Z)
at() { date -u -d "$BASE + $1 minutes" +%Y-%m-%dT%H:%M:%S.000Z; }
in_window() { echo "first_event_time >= '$1' AND first_event_time < timestamptz '$1' + interval '5 minutes'"; }

step "Phase 1 and 2 scenarios on $CACHE (now): shell-attack, file-tamper"
sim shell-attack --scenario shell-attack --pod "$CACHE"
sim file-tamper --scenario file-tamper --pod "$CACHE"
settle
ok "$(db -c "SELECT count(*) FROM detections") detections so far"

step "Phase 3 scenarios in past windows"
KC=$(at 0); TP=$(at 10); LB=$(at 20); PR=$(at 30); BN=$(at 40); HC=$(at 50)
sim kill-chain --scenario kill-chain --pod "$PAYMENTS" --at "$KC"
sim two-pods --scenario two-pods --pod "$PAYMENTS" --pod "$BATCH" --at "$TP"
sim late-bridge-bursts --scenario late-bridge --pod "$PAYMENTS" --at "$LB" --spread 3 --gap 33 --part bursts
settle
sim late-bridge-late --scenario late-bridge --pod "$PAYMENTS" --at "$LB" --spread 3 --gap 33 --part late
sim pid-reuse --scenario pid-reuse --pod "$PAYMENTS" --at "$PR"
sim benign-noise --scenario benign-noise --pod "$CACHE" --at "$BN"
sim hostile --scenario hostile-cmdline --pod "$PAYMENTS" --at "$HC"
settle
KC_ID=$(db -c "SELECT id FROM incidents WHERE $(in_window "$KC")")
HOSTILE_ID=$(db -c "SELECT id FROM incidents WHERE $(in_window "$HC")")
assert_eq "kill-chain" "100 critical" "$(db -c "SELECT risk_score || ' ' || risk_band FROM incidents WHERE id = '$KC_ID'")"
assert_eq "late-bridge merged" "100" "$(db -c "SELECT risk_score FROM incidents WHERE $(in_window "$LB") AND merged_into IS NULL")"
assert_eq "pid-reuse" "96" "$(db -c "SELECT risk_score FROM incidents WHERE $(in_window "$PR")")"
assert_eq "benign-noise incidents" "0" "$(db -c "SELECT count(*) FROM incidents WHERE $(in_window "$BN")")"
[ -n "$HOSTILE_ID" ] || fail "no hostile-cmdline incident"
ok "hostile-cmdline incident $HOSTILE_ID"
ok "$(db -c "SELECT count(*) FROM incidents WHERE merged_into IS NULL") incidents on file"

step "Creating test users with users:create --password-stdin"
PASSWORD="e2e-$(openssl rand -hex 12)"
TAG=$(openssl rand -hex 3)
for who in admin:admin viewer:viewer viewer2:viewer locked:viewer; do
  email="${who%%:*}-${TAG}@e2e.test"
  printf '%s\n' "$PASSWORD" | npm run -s users:create -- --email "$email" --role "${who##*:}" --password-stdin >"$LOG_DIR/users-${who%%:*}.log" 2>&1 \
    || fail "users:create ${who%%:*} failed"
done
assert_eq "users created" "4" "$(db -c "SELECT count(*) FROM users WHERE email LIKE '%-${TAG}@e2e.test'")"

step "Security headers on a page, a redirect, an API 401 and a static file"
W="http://127.0.0.1:${E2E_WEB_PORT}"
for path in / /app/incidents /api/incidents; do
  h=$(curl -s -o /dev/null -D - "$W$path")
  grep -qi "^content-security-policy: default-src 'self'; script-src 'self' 'nonce-" <<<"$h" || fail "$path: no nonce CSP"
  grep -qi "frame-ancestors 'none'" <<<"$h" || fail "$path: no frame-ancestors"
  grep -qi '^x-content-type-options: nosniff' <<<"$h" || fail "$path: no nosniff"
  grep -qi '^referrer-policy: same-origin' <<<"$h" || fail "$path: no referrer policy"
  grep -qi '^permissions-policy: camera=()' <<<"$h" || fail "$path: no permissions policy"
  ! grep -qi 'unsafe-eval\|unsafe-inline' <<<"$h" || fail "$path: unsafe CSP source in production"
  ok "$path ($(grep -i '^HTTP' <<<"$h" | tr -d '\r'))"
done
asset=$(curl -s "$W/" | grep -oE '/_next/static/[^"]+\.js' | head -1)
grep -qi '^x-content-type-options: nosniff' <<<"$(curl -s -o /dev/null -D - "$W$asset")" || fail "static file without nosniff"
ok "static file $asset has the static headers"

step "Playwright suite (both themes, drills 1-7 and 9, keyboard, polling)"
export E2E_WEB="$W" E2E_API_PORT E2E_PASSWORD="$PASSWORD" E2E_POLL_SECONDS="$POLL" E2E_LOGIN_WINDOW_MINUTES=1
export E2E_ADMIN="admin-${TAG}@e2e.test" E2E_VIEWER="viewer-${TAG}@e2e.test" E2E_VIEWER2="viewer2-${TAG}@e2e.test" E2E_LOCKED="locked-${TAG}@e2e.test"
export E2E_KC_ID="$KC_ID" E2E_HOSTILE_ID="$HOSTILE_ID" E2E_SHOTS="$SHOTS" E2E_OUT="$LOG_DIR/playwright"
export E2E_SIM_KILLCHAIN="cd '$PWD' && $SIM --scenario kill-chain --pod $PAYMENTS >>'$LOG_DIR/sim-live.log' 2>&1"
export E2E_API_STOP="pid=\$(ss -ltnpH 'sport = :${E2E_API_PORT}' | grep -oP 'pid=\\K[0-9]+' | head -1); [ -n \"\$pid\" ] && kill \$pid; for i in \$(seq 1 40); do ss -ltnH 'sport = :${E2E_API_PORT}' | grep -q . || exit 0; sleep 0.25; done; exit 1"
export E2E_API_START="$API_START_CMD"
set +e
npx --no-install playwright test -c apps/web/tests/e2e/playwright.config.ts 2>&1 | tee "$LOG_DIR/playwright.log" | sed 's/^/   | /'
pw=${PIPESTATUS[0]}
set -e
[ "$pw" = 0 ] || fail "the Playwright suite failed"
ok "Playwright suite passed"

step "Drill 8: a wrong API_READ_KEY in the web app"
stop web
WRONG="$(openssl rand -hex 32)"  # right format (64 hex), wrong value: the API answers 401
start web web-wrongkey env NODE_ENV=production API_READ_KEY="$WRONG" node --env-file=.env --import tsx apps/web/server.ts
wait_log web-wrongkey.log 'listening on' 30 || fail "web app (wrong key) did not start"
JAR="$LOG_DIR/jar"
code=$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -H "origin: $W" -H 'content-type: application/json' \
  --data-binary @<(jq -n --arg e "$E2E_VIEWER" --arg p "$PASSWORD" '{email: $e, password: $p}') "$W/api/session")
assert_eq "sign-in (it does not need the API)" 200 "$code"
body=$(curl -s -b "$JAR" "$W/app/incidents")
grep -q 'Could not load this right now.' <<<"$body" || fail "no calm message in the page"
api_body=$(curl -s -b "$JAR" "$W/api/incidents")
assert_eq "/api/incidents with a wrong key" '{"error":{"code":"unavailable","message":"Could not load this right now"}}' "$api_body"
grep -q 'CONFIGURATION ERROR' "$LOG_DIR/web-wrongkey.log" || fail "no loud configuration error in the web log"
ok "web log: $(grep -o 'CONFIGURATION ERROR[^"]*' "$LOG_DIR/web-wrongkey.log" | head -1)"
for k in "$WRONG" "$API_READ_KEY"; do
  if grep -qF -- "$k" <<<"$body$api_body"; then fail "a key appears in a response"; fi
  if grep -qF -- "$k" "$LOG_DIR"/web*.log; then fail "a key appears in the web log"; fi
done
ok "neither key appears in any response or web log"
stop web

step "Secrets stay out of logs"
for f in "$LOG_DIR"/*.log; do
  if grep -qF -- "$PASSWORD" "$f"; then fail "the test password appears in $(basename "$f")"; fi
  if grep -qF -- "$API_READ_KEY" "$f"; then fail "the API key appears in $(basename "$f")"; fi
done
ok "no password or API key in $(ls "$LOG_DIR"/*.log | wc -l) log files"

step "Stopping services"
for name in correlator watcher worker ingest; do stop "$name"; done
stop_port "$E2E_API_PORT"

RESULT=0
printf '\nScreenshots for the visual check: %s\n' "$SHOTS"
printf '\nE2E PHASE 4 PASSED\n'
