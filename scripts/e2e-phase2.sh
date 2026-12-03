#!/usr/bin/env bash
# End-to-end check of Phase 2 against the real kind cluster:
#   cluster -> k8s watcher -> ingest -> Redis -> worker (enrich + detect) -> Postgres
#
# Creates the cluster if missing, starts ingest, worker and watcher, waits up to
# 60 s for the demo workloads, then asserts:
#   - each risky demo produces exactly its expected configuration violations, once
#     (k8s/demo/expected-checks.json), and payments produces none
#   - shell-attack --pod against the real payments pod is enriched as payments
#   - restarting the watcher adds no new violation events
# Exits non-zero on any failure.
#
# It uses its OWN database (kubeshield_e2e2), stream prefix (e2e2:) and port
# (4011), so it never touches your dev data. Set KEEP=1 to keep them for inspection.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

E2E_DB=kubeshield_e2e2
E2E_PORT=4011
E2E_PREFIX="e2e2:"
LOG_DIR=$(mktemp -d)
RESULT=1
declare -A PIDS=()

step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }

fail() {
  echo "E2E PHASE 2 FAILED: $*" >&2
  for f in "$LOG_DIR"/*.log; do
    [ -e "$f" ] && { echo "--- last lines of $f" >&2; tail -n 15 "$f" >&2; }
  done
  exit 1
}

stop() { # name: SIGINT (what Ctrl+C sends), then force after 15 s
  local pid=${PIDS[$1]:-}
  [ -n "$pid" ] || return 0
  kill -INT "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null || true
  unset "PIDS[$1]"
}

cleanup() {
  for name in "${!PIDS[@]}"; do stop "$name"; done
  if [ "${KEEP:-0}" != 1 ] && [ -n "${POSTGRES_PASSWORD:-}" ]; then
    admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)" >/dev/null 2>&1 || true
    redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" 2>/dev/null | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null 2>&1 || true
  fi
  if [ "$RESULT" = 0 ]; then rm -rf "$LOG_DIR"; else echo "logs kept in $LOG_DIR" >&2; fi
}
trap cleanup EXIT

# node lives in nvm and kind/kubectl in ~/.local/bin; non-interactive shells may have neither.
if ! command -v node >/dev/null && [ -s "$HOME/.nvm/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.nvm/nvm.sh" >/dev/null
fi
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac

step "Checking tools"
for tool in node npm docker kind kubectl psql redis-cli jq curl openssl; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
ok "node $(node --version), kind $(kind version | cut -d' ' -f2), kubectl $(kubectl version --client -o json | jq -r .clientVersion.gitVersion)"

step "Preparing the project, Redis, Postgres and the cluster"
[ -d node_modules ] || npm ci --silent
bash scripts/init-env.sh >/dev/null
set -a; . ./.env; set +a
docker compose up -d --wait >/dev/null 2>&1 || fail "docker compose could not bring Redis and Postgres up healthy"
bash scripts/k8s-up.sh >"$LOG_DIR/k8s-up.log" 2>&1 || fail "npm run k8s:up failed"
ok "redis and postgres healthy; cluster up, demo workloads Ready, fresh watcher kubeconfig"

admin() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -tAq "$@"; }
db() { PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5433 -U "$POSTGRES_USER" -d "$E2E_DB" -v ON_ERROR_STOP=1 -tAq "$@"; }
k() { kubectl --context kind-kubeshield "$@"; }

step "Starting from a clean state"
if (exec 3<>/dev/tcp/127.0.0.1/$E2E_PORT) 2>/dev/null; then fail "port $E2E_PORT is already in use"; fi
admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)"
admin -c "CREATE DATABASE ${E2E_DB}"
redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null
# Everything started below inherits these, which override the values in .env.
export DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5433/${E2E_DB}"
export STREAM_PREFIX="$E2E_PREFIX" INGEST_PORT="$E2E_PORT" INGEST_HOST=127.0.0.1 INGEST_URL="http://127.0.0.1:${E2E_PORT}"
export WORKER_BACKFILL_INTERVAL_MS=5000
npm run -s db:migrate >"$LOG_DIR/migrate.log" 2>&1 || fail "migrations failed"
ok "fresh database ${E2E_DB} with migrations 001 to 005, no ${E2E_PREFIX}* keys in Redis"

start() { # name entry log
  node --env-file=.env --import tsx "$2" >"$LOG_DIR/$3.log" 2>&1 &
  PIDS[$1]=$!
}

step "Starting ingest (port $E2E_PORT), worker and k8s watcher"
start ingest services/ingest/src/server.ts ingest
start worker services/worker/src/main.ts worker
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null || fail "ingest did not become ready"
grep -q '"msg":"rules loaded"' "$LOG_DIR/worker.log" || { sleep 2; grep -q '"msg":"rules loaded"' "$LOG_DIR/worker.log" || fail "worker did not load the rules"; }
start watcher services/k8s-watcher/src/main.ts watcher-1
ok "all three running"

DEMOS="'payments','batch','platform','legacy'"
EXPECTED=$(jq '[to_entries[] | select(.key | startswith("_") | not) | .value | length] | add' k8s/demo/expected-checks.json)

step "Waiting up to 60 s for the demo workloads and their $EXPECTED expected violations"
for _ in $(seq 1 120); do
  demo_pods=$(db -c "SELECT count(*) FROM workloads WHERE namespace IN ($DEMOS) AND deleted_at IS NULL")
  violations=$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch' AND detected_at IS NOT NULL")
  [ "$demo_pods" -ge 4 ] && [ "$violations" -ge "$EXPECTED" ] && break
  sleep 0.5
done
[ "$demo_pods" -ge 4 ] || fail "only $demo_pods demo pods appeared in workloads"
sleep 2 # anything extra would arrive now
ok "$demo_pods demo pods stored; $violations violation events detected"

assert_eq() { # description, expected, actual
  [ "$2" = "$3" ] || fail "$1: expected '$2' but got '$3'"
  ok "$1 = $3"
}

step "Checking configuration violations against k8s/demo/expected-checks.json"
for key in $(jq -r 'keys[] | select(startswith("_") | not)' k8s/demo/expected-checks.json); do
  ns=${key%%/*}; workload=${key#*/}
  want=$(jq -r --arg k "$key" '.[$k] | sort | join(",")' k8s/demo/expected-checks.json)
  got=$(db -c "SELECT coalesce(string_agg(check_id, ',' ORDER BY check_id), '') FROM (
                 SELECT raw->'output_fields'->>'ks.check_id' AS check_id FROM events
                  WHERE origin = 'k8s-watch' AND namespace = '$ns' AND workload_name = '$workload') v")
  assert_eq "$key violations (each exactly once)" "${want:-}" "$got"
done
assert_eq "violation events from pods that are not demo workloads, in the demo namespaces" 0 \
  "$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch' AND namespace IN ($DEMOS) AND workload_name NOT IN ('payments','legacy-batch','node-agent','old-cache')")"
assert_eq "violation events from kind's own namespaces (skipped)" 0 \
  "$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch' AND namespace IN ('kube-system','local-path-storage')")"
assert_eq "payments detections above the lowest band" 0 \
  "$(db -c "SELECT count(*) FROM detections d JOIN events e USING (event_id) WHERE e.namespace = 'payments' AND d.severity <> 'low'")"
assert_eq "violation events that are not enriched" 0 \
  "$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch' AND enrichment_status <> 'enriched'")"
assert_eq "configuration detections (one per violation)" "$EXPECTED" \
  "$(db -c "SELECT count(*) FROM detections WHERE rule_id LIKE 'KS-CFG-%'")"
assert_eq "highest configuration score (node-agent docker.sock in protected platform: 85 + 10)" 95 \
  "$(db -c "SELECT max(score_final) FROM detections WHERE rule_id LIKE 'KS-CFG-%'")"

step "Sending shell-attack at the real payments pod"
POD=$(k get pod -n payments -l app=payments -o jsonpath='{.items[0].metadata.name}')
[ -n "$POD" ] || fail "no payments pod in the cluster"
node --env-file=.env --import tsx tools/simulator/src/cli.ts --scenario shell-attack --pod "payments/$POD" --rate 20 \
  >"$LOG_DIR/sim-attack.log" 2>&1 || fail "shell-attack --pod failed"
for _ in $(seq 1 40); do
  [ "$(db -c "SELECT count(*) FROM events WHERE origin = 'runtime' AND detected_at IS NOT NULL")" -ge 4 ] && break
  sleep 0.25
done
assert_eq "attack events enriched as Deployment/payments" "4" \
  "$(db -c "SELECT count(*) FROM events WHERE origin = 'runtime' AND pod = '$POD' AND enrichment_status = 'enriched' AND workload_kind = 'Deployment' AND workload_name = 'payments'")"
attack_detections=$(db -c "SELECT count(*) FROM detections d JOIN events e USING (event_id) WHERE e.origin = 'runtime' AND e.workload_name = 'payments'")
[ "$attack_detections" -ge 5 ] || fail "shell-attack: expected at least 5 detections, got $attack_detections"
ok "shell-attack detections = $attack_detections (at least 5)"
assert_eq "attack rules" "KS-RT-001,KS-RT-002,KS-RT-004,KS-RT-006,KS-RT-007" \
  "$(db -c "SELECT string_agg(DISTINCT rule_id, ',' ORDER BY rule_id) FROM detections d JOIN events e USING (event_id) WHERE e.origin = 'runtime'")"
assert_eq "KS-RT-004 score (70 + protected namespace)" 80 \
  "$(db -c "SELECT score_final FROM detections WHERE rule_id = 'KS-RT-004'")"
assert_eq "dead-letter entries" 0 "$(redis-cli -u "$REDIS_URL" xlen "${E2E_PREFIX}events:dead")"

step "Restarting the watcher (must add no violation events)"
before=$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch'")
stop watcher
grep -q '"msg":"shutdown complete"' "$LOG_DIR/watcher-1.log" || fail "watcher did not shut down cleanly"
start watcher services/k8s-watcher/src/main.ts watcher-2
for _ in $(seq 1 60); do grep -q '"msg":"initial sync complete"' "$LOG_DIR/watcher-2.log" && break; sleep 0.5; done
grep -q '"msg":"initial sync complete"' "$LOG_DIR/watcher-2.log" || fail "restarted watcher did not sync"
sleep 5
assert_eq "violation events after the restart" "$before" "$(db -c "SELECT count(*) FROM events WHERE origin = 'k8s-watch'")"
assert_eq "violations the restarted watcher reported" 0 "$(grep -c '"msg":"violations reported"' "$LOG_DIR/watcher-2.log" || true)"

step "Stopping services cleanly"
for name in watcher worker ingest; do stop "$name"; done
for f in ingest worker watcher-2; do
  grep -q '"msg":"shutdown complete"' "$LOG_DIR/$f.log" || fail "$f did not shut down cleanly"
done
ok "ingest, worker and watcher logged 'shutdown complete'"

RESULT=0
printf '\nE2E PHASE 2 PASSED\n'
