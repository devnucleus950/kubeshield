#!/usr/bin/env bash
# End-to-end check of Phase 5 against the real kind cluster and the whole stack, including
# a real responder that changes the cluster.
#
# From a clean state (its OWN database kubeshield_e2e5, stream prefix e2e5:, ports ingest
# 4014, API 4114, web 3200) and its own test pods in the payments namespace, which it
# deletes at the end. KEEP=1 keeps the database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

E2E_DB=kubeshield_e2e5
E2E_PORT=4014
E2E_API_PORT=4114
E2E_WEB_PORT=3200
E2E_PREFIX="e2e5:"
NS=payments
TARGET=ks-e2e-target
PROBE=ks-e2e-probe
IMAGE=busybox:1.38.0
LOG_DIR=$(mktemp -d)
SHOTS=$(mktemp -d -t kubeshield-shots-XXXX)
RESULT=1
declare -A PIDS=()

step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }

fail() {
  echo "E2E PHASE 5 FAILED: $*" >&2
  for f in "$LOG_DIR"/*.log; do
    [ -e "$f" ] && { echo "--- last lines of $f" >&2; tail -n 12 "$f" | cut -c1-400 >&2; }
  done
  exit 1
}

stop() { # name: SIGTERM, then force after 25 s
  local pid=${PIDS[$1]:-}
  [ -n "$pid" ] || return 0
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
  unset "PIDS[$1]"
}

case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac
if ! command -v node >/dev/null && [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null
fi
k() { kubectl --context kind-kubeshield "$@"; }
n() { k -n "$NS" "$@"; }

RESPONDER_PIDFILE="$LOG_DIR/responder.pid"
stop_responder() {
  [ -s "$RESPONDER_PIDFILE" ] || return 0
  local pid
  pid=$(cat "$RESPONDER_PIDFILE")
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
  : >"$RESPONDER_PIDFILE"
}

cleanup_cluster() {
  n delete pod "$TARGET" "$PROBE" ks-e2e-bare --ignore-not-found --grace-period=1 >/dev/null 2>&1 || true
  n delete deployment ks-e2e-deploy --ignore-not-found >/dev/null 2>&1 || true
  n delete networkpolicy ks-e2e-allow --ignore-not-found >/dev/null 2>&1 || true
  # Only policies KubeShield made.
  n delete networkpolicy -l app.kubernetes.io/managed-by=kubeshield --ignore-not-found >/dev/null 2>&1 || true
}

cleanup() {
  stop_responder
  for name in "${!PIDS[@]}"; do stop "$name"; done
  cleanup_cluster
  if [ "${KEEP:-0}" != 1 ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
    admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)" >/dev/null 2>&1 || true
    redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" 2>/dev/null | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null 2>&1 || true
  fi
  if [ "$RESULT" = 0 ]; then rm -rf "$LOG_DIR"; else echo "logs kept in $LOG_DIR" >&2; fi
}
trap cleanup EXIT

step "Checking tools"
for tool in node npm npx docker kind kubectl psql redis-cli jq curl openssl; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
ok "all present"

step "Preparing the project, Redis, Postgres, the cluster and the responder's credentials"
bash scripts/init-env.sh >/dev/null
set -a; . ./.env; set +a
[ -n "${RESPONDER_DATABASE_URL:-}" ] || fail "RESPONDER_DATABASE_URL is not set (run npm run env:init)"
docker compose up -d --wait >/dev/null 2>&1 || fail "docker compose could not bring Redis and Postgres up healthy"
bash scripts/k8s-up.sh >"$LOG_DIR/k8s-up.log" 2>&1 || fail "npm run k8s:up failed"
bash scripts/k8s-responder-creds.sh >"$LOG_DIR/creds.log" 2>&1 || fail "k8s:responder-creds failed"
bash scripts/k8s-check-netpol.sh >"$LOG_DIR/netpol.log" 2>&1 || fail "k8s:check-netpol failed: this cluster does not enforce NetworkPolicy"
ok "$(tail -1 "$LOG_DIR/netpol.log")"

admin() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -tAq "$@"; }
db() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d "$E2E_DB" -v ON_ERROR_STOP=1 -tAq "$@"; }
assert_eq() { # description, expected, actual
  [ "$2" = "$3" ] || fail "$1: expected '$2' but got '$3'"
  ok "$1 = $3"
}

step "Starting from a clean state"
for p in $E2E_PORT $E2E_API_PORT $E2E_WEB_PORT; do
  if (exec 3<>/dev/tcp/127.0.0.1/"$p") 2>/dev/null; then fail "port $p is already in use"; fi
done
cleanup_cluster
admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)"
admin -c "CREATE DATABASE ${E2E_DB}"
redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null
export DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5433/${E2E_DB}"
export CORRELATOR_DATABASE_URL="${CORRELATOR_DATABASE_URL%/*}/${E2E_DB}"
export API_DATABASE_URL="${API_DATABASE_URL%/*}/${E2E_DB}"
export WEB_DATABASE_URL="${WEB_DATABASE_URL%/*}/${E2E_DB}"
export RESPONDER_DATABASE_URL="${RESPONDER_DATABASE_URL%/*}/${E2E_DB}"
export STREAM_PREFIX="$E2E_PREFIX" INGEST_PORT="$E2E_PORT" INGEST_HOST=127.0.0.1 INGEST_URL="http://127.0.0.1:${E2E_PORT}"
export API_HOST=127.0.0.1 API_PORT="$E2E_API_PORT"
W="http://127.0.0.1:${E2E_WEB_PORT}"
export WEB_HOST=127.0.0.1 WEB_PORT="$E2E_WEB_PORT" WEB_ORIGIN="$W" WEB_API_URL="http://127.0.0.1:${E2E_API_PORT}"
export INCIDENTS_POLL_SECONDS=5 RESPONSES_POLL_SECONDS=2 RESPONDER_POLL_MS=500
export INCIDENT_QUIET_SECONDS=20 CORRELATOR_POLL_MS=500 WORKER_BACKFILL_INTERVAL_MS=5000
export RESPONSE_REQUEST_TTL_MINUTES=30 RESPONSE_APPROVED_MAX_AGE_MINUTES=5 RESPONDER_STALE_EXECUTING_SECONDS=10
export RESPONSE_NAMESPACES=payments,batch,platform,legacy
export LOGIN_WINDOW_MINUTES=15 LOGIN_MAX_FAILURES=5 LOGIN_IP_MAX_FAILURES=20 LOGIN_GLOBAL_WARN_FAILURES=15 WEB_TRUSTED_PROXIES=
npm run -s db:migrate >"$LOG_DIR/migrate.log" 2>&1 || fail "migrations failed"
ok "fresh database ${E2E_DB}"
env -u NODE_ENV npm run -s web:build >"$LOG_DIR/build.log" 2>&1 || fail "next build failed"
ok "web app built"

start() { # name log command...
  local name=$1 log=$2; shift 2
  "$@" >"$LOG_DIR/$log.log" 2>&1 &
  PIDS[$name]=$!
}
wait_log() { # file pattern seconds
  for _ in $(seq 1 $(($3 * 4))); do grep -q "$2" "$LOG_DIR/$1" 2>/dev/null && return 0; sleep 0.25; done
  return 1
}
# The responder has its own start/stop, with a pid file the browser tests can use too.
responder_start_command() { # extra environment, e.g. "RESPONSE_EXECUTE=false"
  # Separate statements: only the responder itself is put in the background, with all of
  # its output redirected, so whoever runs this command is not left waiting on its pipes.
  printf "cd '%s' || exit 1; : >'%s'; setsid bash -c 'echo \$\$ >\"%s\"; exec env %s node --env-file=.env --import tsx services/responder/src/main.ts' >>'%s' 2>&1 </dev/null & for i in \$(seq 1 80); do [ -s '%s' ] && exit 0; sleep 0.25; done; exit 1" \
    "$PWD" "$LOG_DIR/responder.pid" "$RESPONDER_PIDFILE" "$1" "$LOG_DIR/responder.log" "$RESPONDER_PIDFILE"
}
start_responder() { # true|false [extra environment]
  stop_responder
  local before
  before=$(grep -c '"msg":"responder started' "$LOG_DIR/responder.log" 2>/dev/null || true)
  bash -c "$(responder_start_command "RESPONSE_EXECUTE=$1 ${2:-}")" || fail "the responder did not start"
  for _ in $(seq 1 80); do
    [ "$(grep -c '"msg":"responder started' "$LOG_DIR/responder.log" 2>/dev/null || true)" -gt "${before:-0}" ] && return 0
    sleep 0.25
  done
  fail "the responder did not report that it started"
}

step "Test pods: a web server (the target) and a probe, in $NS"
pod_yaml() { # name command-json
  cat <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $1
  namespace: $NS
  labels: { app: $1 }
spec:
  automountServiceAccountToken: false
  terminationGracePeriodSeconds: 1
  containers:
    - name: main
      image: $IMAGE
      command: $2
YAML
}
pod_yaml "$TARGET" '["sh", "-c", "mkdir -p /tmp/www && echo ok > /tmp/www/index.html && exec httpd -f -p 8080 -h /tmp/www"]' | k apply -f - >/dev/null
pod_yaml "$PROBE" '["sleep", "3600"]' | k apply -f - >/dev/null
n wait --for=condition=Ready "pod/$TARGET" "pod/$PROBE" --timeout=90s >/dev/null || fail "test pods not Ready"
TARGET_IP=$(n get pod "$TARGET" -o jsonpath='{.status.podIP}')
reaches() { n exec "$PROBE" -- wget -q -T 3 -O /dev/null "http://$TARGET_IP:8080/" >/dev/null 2>&1; }
traffic() { # open|blocked description
  local state
  for _ in 1 2 3 4 5; do
    if reaches; then state=open; else state=blocked; fi
    [ "$state" = "$1" ] && { ok "traffic $2: $state"; return 0; }
    sleep 1
  done
  fail "traffic $2: expected $1, got $state"
}
traffic open "from the probe to the target"

step "Starting ingest, worker, watcher, correlator, read API, web app and responder (execution ON)"
start ingest ingest node --env-file=.env --import tsx services/ingest/src/server.ts
start worker worker node --env-file=.env --import tsx services/worker/src/main.ts
start watcher watcher node --env-file=.env --import tsx services/k8s-watcher/src/main.ts
start correlator correlator node --env-file=.env --import tsx services/correlator/src/main.ts
start api api node --env-file=.env --import tsx services/api/src/main.ts
start web web env NODE_ENV=production node --env-file=.env --import tsx apps/web/server.ts
for _ in $(seq 1 80); do curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null 2>&1 && break; sleep 0.25; done
wait_log worker.log '"msg":"rules loaded"' 20 || fail "worker did not load the rules"
wait_log correlator.log '"msg":"correlator started (holding the lock)"' 20 || fail "correlator did not start"
wait_log web.log "listening on $W (production)" 30 || fail "web app did not start"
start_responder true
wait_log responder.log 'EXECUTION IS ON' 5 || fail "execution is not on"
ok "all seven running"

step "A kill-chain incident on the target pod"
known() { [ "$(db -c "SELECT count(*) FROM workloads WHERE namespace = '$NS' AND pod_name = '$1' AND deleted_at IS NULL")" = 1 ]; }
SIM="node --env-file=.env --import tsx tools/simulator/src/cli.ts --target $INGEST_URL"
incident_on() { # namespace/pod -> prints the incident id
  local ns=${1%%/*} pod=${1##*/} id=""
  for _ in $(seq 1 120); do
    [ "$(db -c "SELECT count(*) FROM workload_containers c JOIN workloads w USING (pod_uid) WHERE w.namespace = '$ns' AND w.pod_name = '$pod' AND w.deleted_at IS NULL")" -ge 1 ] && break
    sleep 0.5
  done
  $SIM --scenario kill-chain --pod "$1" >>"$LOG_DIR/sim.log" 2>&1 || fail "simulator failed for $1"
  for _ in $(seq 1 120); do
    id=$(db -c "SELECT id FROM incidents WHERE namespace = '$ns' AND pod_name = '$pod' AND merged_into IS NULL ORDER BY risk_score DESC LIMIT 1")
    if [ -n "$id" ] && [ "$(db -c "SELECT count(*) FROM detections d WHERE NOT EXISTS (SELECT 1 FROM detection_outcomes o WHERE o.detection_id = d.detection_id)")" = 0 ]; then
      echo "$id"
      return 0
    fi
    sleep 0.5
  done
  fail "no incident appeared for $1"
}
INCIDENT=$(incident_on "$NS/$TARGET")
ok "incident $INCIDENT on $NS/$TARGET"

step "Test users: a viewer, an analyst and two admins"
PASSWORD="e2e-$(openssl rand -hex 12)"
TAG=$(openssl rand -hex 3)
for who in viewer:viewer analyst:analyst admin:admin admin2:admin; do
  printf '%s\n' "$PASSWORD" | npm run -s users:create -- --email "${who%%:*}-${TAG}@e2e.test" --role "${who##*:}" --password-stdin >"$LOG_DIR/users-${who%%:*}.log" 2>&1 \
    || fail "users:create ${who%%:*} failed"
done
assert_eq "users created" "4" "$(db -c "SELECT count(*) FROM users")"
export E2E_VIEWER="viewer-${TAG}@e2e.test" E2E_ANALYST="analyst-${TAG}@e2e.test" E2E_ADMIN="admin-${TAG}@e2e.test" E2E_ADMIN2="admin2-${TAG}@e2e.test"

# ---- browser ----
step "Browser tests (the real responder isolates and un-isolates the target)"
export E2E_WEB="$W" E2E_API_PORT E2E_PASSWORD="$PASSWORD" E2E_INCIDENT="$INCIDENT" E2E_TARGET="$TARGET" E2E_SHOTS="$SHOTS" E2E_OUT="$LOG_DIR/playwright"
export E2E_RESPONDER_STOP="pid=\$(cat '$RESPONDER_PIDFILE'); kill \$pid; for i in \$(seq 1 60); do kill -0 \$pid 2>/dev/null || exit 0; sleep 0.25; done; exit 1"
export E2E_RESPONDER_START="$(responder_start_command 'RESPONSE_EXECUTE=true')"
set +e
npx --no-install playwright test -c apps/web/tests/e2e-phase5/playwright.config.ts 2>&1 | tee "$LOG_DIR/playwright.log" | sed 's/^/   | /'
pw=${PIPESTATUS[0]}
set -e
[ "$pw" = 0 ] || fail "the Playwright suite failed"
assert_eq "isolate policies left in the cluster after the browser run" "0" "$(n get networkpolicy -l app.kubernetes.io/managed-by=kubeshield -o name | wc -l)"
traffic open "after the browser run"

step "Secrets stay out of logs"
TOKEN=$(sed -n 's/^ *token: //p' "${RESPONDER_KUBECONFIG:-.kube/kubeshield-responder.kubeconfig}")
for f in "$LOG_DIR"/*.log; do
  for secret in "$PASSWORD" "$API_READ_KEY" "$TOKEN"; do
    if grep -qF -- "$secret" "$f"; then fail "a secret appears in $(basename "$f")"; fi
  done
done
ok "no password, API key or cluster token in $(ls "$LOG_DIR"/*.log | wc -l) log files"

RESULT=0
printf '\nScreenshots: %s\n' "$SHOTS"
printf '\nE2E PHASE 5 PASSED\n'
