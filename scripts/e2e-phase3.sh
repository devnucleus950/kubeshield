#!/usr/bin/env bash
# End-to-end check of Phase 3 against the real kind cluster:
#   simulator -> ingest -> Redis -> worker (enrich + detect) -> Postgres
#   -> correlator (incidents, trees, scores, explanations) -> read API
#
# Starts ingest, worker, k8s watcher, correlator and API with INCIDENT_QUIET_SECONDS=20,
# then runs every Phase 3 scenario against the real demo pods. Each scenario gets its
# own window of (past) event times, minutes apart, so they never share a session:
#   kill-chain   payments              one incident, 4 stages, 100 critical, breakdown adds up, tree shape
#   two-pods     payments+legacy-batch two incidents, one per pod
#   late-bridge  payments              two incidents (63, 88), then the late event merges them (100)
#   pid-reuse    payments              one incident (96), pid 4242 in two generations
#   benign-noise old-cache             no incident, every detection skipped_low
#   pid-reuse    old-cache, NOW        open while active, closed after the 20 s quiet period
# Then: correlate:rebuild --dry-run gives zero differences (drill 3) and --apply refuses
# while the correlator runs; the API answers 401 / 405 / clamped limit / merged pointer and
# listens on loopback only; everything shuts down cleanly.
#
# It uses its OWN database (kubeshield_e2e3), stream prefix (e2e3:) and ports (ingest
# 4012, API 4112), so it never touches your dev data. Set KEEP=1 to keep them.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

E2E_DB=kubeshield_e2e3
E2E_PORT=4012
E2E_API_PORT=4112
E2E_PREFIX="e2e3:"
QUIET=20
LOG_DIR=$(mktemp -d)
RESULT=1
declare -A PIDS=()

step() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok: %s\n' "$*"; }

fail() {
  echo "E2E PHASE 3 FAILED: $*" >&2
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
for tool in node npm docker kind kubectl psql redis-cli jq curl openssl ss; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done
ok "node $(node --version), kind $(kind version | cut -d' ' -f2)"

step "Preparing the project, Redis, Postgres and the cluster"
[ -d node_modules ] || npm ci --silent
bash scripts/init-env.sh >/dev/null
set -a; . ./.env; set +a
for v in CORRELATOR_DATABASE_URL API_DATABASE_URL API_READ_KEY; do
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
for p in $E2E_PORT $E2E_API_PORT; do
  if (exec 3<>/dev/tcp/127.0.0.1/"$p") 2>/dev/null; then fail "port $p is already in use"; fi
done
admin -c "DROP DATABASE IF EXISTS ${E2E_DB} WITH (FORCE)"
admin -c "CREATE DATABASE ${E2E_DB}"
redis-cli -u "$REDIS_URL" --scan --pattern "${E2E_PREFIX}*" | xargs -r redis-cli -u "$REDIS_URL" del >/dev/null
# Everything started below inherits these, which override the values in .env.
export DATABASE_URL="postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5433/${E2E_DB}"
export CORRELATOR_DATABASE_URL="${CORRELATOR_DATABASE_URL%/*}/${E2E_DB}"
export API_DATABASE_URL="${API_DATABASE_URL%/*}/${E2E_DB}"
export STREAM_PREFIX="$E2E_PREFIX" INGEST_PORT="$E2E_PORT" INGEST_HOST=127.0.0.1 INGEST_URL="http://127.0.0.1:${E2E_PORT}"
export API_HOST=127.0.0.1 API_PORT="$E2E_API_PORT"
export INCIDENT_QUIET_SECONDS="$QUIET" CORRELATOR_POLL_MS=500 WORKER_BACKFILL_INTERVAL_MS=5000
npm run -s db:migrate >"$LOG_DIR/migrate.log" 2>&1 || fail "migrations failed"
ok "fresh database ${E2E_DB} with every migration; quiet period ${QUIET} s"

start() { # name entry log
  node --env-file=.env --import tsx "$2" >"$LOG_DIR/$3.log" 2>&1 &
  PIDS[$1]=$!
}
wait_log() { # file pattern seconds
  for _ in $(seq 1 $(($3 * 4))); do grep -q "$2" "$LOG_DIR/$1" && return 0; sleep 0.25; done
  return 1
}

step "Starting ingest, worker, k8s watcher, correlator and API"
start ingest services/ingest/src/server.ts ingest
start worker services/worker/src/main.ts worker
start watcher services/k8s-watcher/src/main.ts watcher
start correlator services/correlator/src/main.ts correlator
start api services/api/src/main.ts api
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "http://127.0.0.1:${E2E_PORT}/readyz" >/dev/null || fail "ingest did not become ready"
wait_log worker.log '"msg":"rules loaded"' 15 || fail "worker did not load the rules"
wait_log correlator.log '"msg":"correlator started (holding the lock)"' 15 || fail "correlator did not start"
wait_log api.log '"msg":"api listening (GET only)"' 15 || fail "api did not start"
for _ in $(seq 1 120); do
  [ "$(db -c "SELECT count(*) FROM workloads WHERE namespace IN ('payments','batch','legacy') AND deleted_at IS NULL")" -ge 3 ] && break
  sleep 0.5
done
ok "all five running; the watcher knows the demo pods"

# ---------------------------------------------------------------- helpers --

# Waits until every detection has an outcome and the count has stopped growing.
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

pod_of() { # namespace label
  k get pod -n "$1" -l "app=$2" -o jsonpath='{.items[0].metadata.name}'
}
PAYMENTS="payments/$(pod_of payments payments)"
BATCH="batch/$(pod_of batch legacy-batch)"
CACHE="legacy/$(pod_of legacy old-cache)"
[ "$PAYMENTS" != "payments/" ] && [ "$BATCH" != "batch/" ] && [ "$CACHE" != "legacy/" ] || fail "demo pods not found in the cluster"

sim() { # log-name args...
  local name=$1; shift
  node --env-file=.env --import tsx tools/simulator/src/cli.ts --target "$INGEST_URL" "$@" >"$LOG_DIR/sim-$name.log" 2>&1 \
    || fail "simulator $name failed"
}

# Each scenario's own window of event times (minutes apart: never one session).
BASE=$(date -u -d "-3 hours" +%Y-%m-%dT%H:%M:00Z)
at() { date -u -d "$BASE + $1 minutes" +%Y-%m-%dT%H:%M:%S.000Z; }
KC=$(at 0); TP=$(at 10); LB=$(at 20); PR=$(at 30); BN=$(at 40)
in_window() { # start-iso -> SQL condition on incidents
  echo "first_event_time >= '$1' AND first_event_time < timestamptz '$1' + interval '5 minutes'"
}
dets_in_window() { # start-iso
  db -c "SELECT count(*) FROM detections d JOIN events e USING (event_id) WHERE e.origin = 'runtime' AND e.occurred_at >= '$1' AND e.occurred_at < timestamptz '$1' + interval '5 minutes'"
}
API="http://127.0.0.1:${E2E_API_PORT}"
api() { curl -s -H @<(printf 'x-api-key: %s\n' "$API_READ_KEY") "$API$1"; }

# ------------------------------------------------------------- scenarios --

step "kill-chain on $PAYMENTS at $KC"
sim kill-chain --scenario kill-chain --pod "$PAYMENTS" --at "$KC"
settle
assert_eq "kill-chain detections" 9 "$(dets_in_window "$KC")"
assert_eq "kill-chain incidents" 1 "$(db -c "SELECT count(*) FROM incidents WHERE $(in_window "$KC")")"
KC_ID=$(db -c "SELECT id FROM incidents WHERE $(in_window "$KC")")
assert_eq "kill-chain risk" "100 critical 9" "$(db -c "SELECT risk_score || ' ' || risk_band || ' ' || detection_count FROM incidents WHERE id = '$KC_ID'")"
stages=$(db -c "SELECT cardinality(stages) FROM incidents WHERE id = '$KC_ID'")
[ "$stages" -ge 4 ] || fail "kill-chain: only $stages stages"
ok "kill-chain stages = $stages (at least 4)"
assert_eq "kill-chain breakdown" "base:80 stage_spread:24 progression:10 repeat:6 clamp:-20 = 100" \
  "$(db -c "SELECT string_agg(factor_key || ':' || points, ' ' ORDER BY position) || ' = ' || sum(points) FROM incident_risk_factors WHERE incident_id = '$KC_ID'")"
assert_eq "kill-chain tree (root, its child, the child's children by first seen)" "1:sh:stub 214:bash 217,218,220,221,222" \
  "$(db -c "SELECT (SELECT pid || ':' || name || ':stub' FROM incident_processes WHERE incident_id = '$KC_ID' AND parent_node_id IS NULL AND stub)
              || ' ' || (SELECT c.pid || ':' || c.name FROM incident_processes c JOIN incident_processes p ON p.incident_id = c.incident_id AND p.node_id = c.parent_node_id WHERE c.incident_id = '$KC_ID' AND p.pid = 1)
              || ' ' || (SELECT string_agg(c.pid::text, ',' ORDER BY c.first_seen, c.pid) FROM incident_processes c JOIN incident_processes p ON p.incident_id = c.incident_id AND p.node_id = c.parent_node_id WHERE c.incident_id = '$KC_ID' AND p.pid = 214)")"
grep -q "possible credential theft with outbound command-and-control traffic" <<<"$(db -c "SELECT title FROM incidents WHERE id = '$KC_ID'")" \
  || fail "kill-chain title is not the expected headline"
ok "kill-chain title: $(db -c "SELECT title FROM incidents WHERE id = '$KC_ID'")"

step "two-pods on $PAYMENTS and $BATCH at $TP"
sim two-pods --scenario two-pods --pod "$PAYMENTS" --pod "$BATCH" --at "$TP"
settle
assert_eq "two-pods detections" 18 "$(dets_in_window "$TP")"
assert_eq "two-pods incidents, one per pod" "2 2" "$(db -c "SELECT count(*) || ' ' || count(DISTINCT pod_uid) FROM incidents WHERE $(in_window "$TP")")"
assert_eq "two-pods pods and bands" "batch/critical payments/critical" \
  "$(db -c "SELECT string_agg(namespace || '/' || risk_band, ' ' ORDER BY namespace) FROM incidents WHERE $(in_window "$TP")")"

step "late-bridge on $PAYMENTS at $LB: the bursts (${QUIET} s quiet, 30 s silence between them)"
sim late-bridge-bursts --scenario late-bridge --pod "$PAYMENTS" --at "$LB" --spread 3 --gap 33 --part bursts
settle
assert_eq "late-bridge bursts: incidents and scores" "63/high 88/critical" \
  "$(db -c "SELECT string_agg(risk_score || '/' || risk_band, ' ' ORDER BY first_event_time) FROM incidents WHERE $(in_window "$LB")")"
LB_FIRST=$(db -c "SELECT id FROM incidents WHERE $(in_window "$LB") ORDER BY first_event_time LIMIT 1")
LB_SECOND=$(db -c "SELECT id FROM incidents WHERE $(in_window "$LB") ORDER BY first_event_time DESC LIMIT 1")
assert_eq "the second burst links back to the first" "$LB_FIRST" "$(db -c "SELECT previous_incident_id FROM incidents WHERE id = '$LB_SECOND'")"

step "late-bridge: the late event in the silence"
sim late-bridge-late --scenario late-bridge --pod "$PAYMENTS" --at "$LB" --spread 3 --gap 33 --part late
settle
assert_eq "late-bridge detections" 7 "$(dets_in_window "$LB")"
assert_eq "late-bridge: survivor (the older one) holds all 7 links, scored again" "$LB_FIRST 7 7 100" \
  "$(db -c "SELECT id || ' ' || detection_count || ' ' || (SELECT count(*) FROM incident_detections WHERE incident_id = i.id) || ' ' || risk_score FROM incidents i WHERE $(in_window "$LB") AND merged_into IS NULL")"
assert_eq "late-bridge: the newer one is merged into it, closed, with no links" "$LB_FIRST closed 0" \
  "$(db -c "SELECT merged_into || ' ' || status || ' ' || (SELECT count(*) FROM incident_detections WHERE incident_id = i.id) FROM incidents i WHERE id = '$LB_SECOND'")"

step "pid-reuse on $PAYMENTS at $PR"
sim pid-reuse --scenario pid-reuse --pod "$PAYMENTS" --at "$PR"
settle
assert_eq "pid-reuse detections" 3 "$(dets_in_window "$PR")"
assert_eq "pid-reuse incident" "1 96 critical" "$(db -c "SELECT count(*) || ' ' || max(risk_score) || ' ' || max(risk_band) FROM incidents WHERE $(in_window "$PR")")"
assert_eq "pid 4242 appears in two generations" "0:curl,1:cat" \
  "$(db -c "SELECT string_agg(generation || ':' || name, ',' ORDER BY generation) FROM incident_processes WHERE pid = 4242 AND incident_id = (SELECT id FROM incidents WHERE $(in_window "$PR"))")"

step "benign-noise on $CACHE at $BN"
sim benign-noise --scenario benign-noise --pod "$CACHE" --at "$BN"
settle
assert_eq "benign-noise detections" 10 "$(dets_in_window "$BN")"
assert_eq "benign-noise incidents" 0 "$(db -c "SELECT count(*) FROM incidents WHERE $(in_window "$BN")")"
assert_eq "benign-noise outcomes" "skipped_low:10" \
  "$(db -c "SELECT string_agg(outcome || ':' || n, ',') FROM (SELECT o.outcome, count(*) AS n FROM detection_outcomes o JOIN detections d USING (detection_id) JOIN events e USING (event_id)
              WHERE e.origin = 'runtime' AND e.occurred_at >= '$BN' AND e.occurred_at < timestamptz '$BN' + interval '5 minutes' GROUP BY 1) x")"

step "A live incident (pid-reuse on $CACHE now): open while active, closed after the ${QUIET} s quiet period"
LIVE_FROM=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
sim live --scenario pid-reuse --pod "$CACHE" --spread 1
settle
LIVE_ID=$(db -c "SELECT id FROM incidents WHERE first_event_time >= '$LIVE_FROM'")
[ -n "$LIVE_ID" ] || fail "no live incident"
assert_eq "live incident status right after" open "$(db -c "SELECT status FROM incidents WHERE id = '$LIVE_ID'")"
for _ in $(seq 1 80); do
  [ "$(db -c "SELECT status FROM incidents WHERE id = '$LIVE_ID'")" = closed ] && break
  sleep 0.5
done
assert_eq "live incident status after the quiet period" "closed true" "$(db -c "SELECT status || ' ' || (closed_at IS NOT NULL) FROM incidents WHERE id = '$LIVE_ID'")"

step "Every detection has exactly one outcome"
assert_eq "detections without an outcome" 0 "$(db -c "SELECT count(*) FROM detections d WHERE NOT EXISTS (SELECT 1 FROM detection_outcomes o WHERE o.detection_id = d.detection_id)")"
assert_eq "outcomes not matching a detection" 0 "$(db -c "SELECT count(*) FROM detection_outcomes o WHERE NOT EXISTS (SELECT 1 FROM detections d WHERE d.detection_id = o.detection_id)")"
assert_eq "linked outcomes vs links" "$(db -c "SELECT count(*) FROM incident_detections")" "$(db -c "SELECT count(*) FROM detection_outcomes WHERE outcome = 'linked'")"
assert_eq "skipped_error outcomes" 0 "$(db -c "SELECT count(*) FROM detection_outcomes WHERE outcome = 'skipped_error'")"

# ---------------------------------------------------------------- rebuild --

step "Drill 3: correlate:rebuild --dry-run equals the live result"
set +e
node --env-file=.env --import tsx tools/correlate-rebuild/src/cli.ts --dry-run >"$LOG_DIR/rebuild-dry.log" 2>&1
code=$?
set -e
sed 's/^/   | /' "$LOG_DIR/rebuild-dry.log"
assert_eq "dry run exit code" 0 "$code"
grep -q '^RESULT: zero differences$' "$LOG_DIR/rebuild-dry.log" || fail "the rebuild differs from the live result"
grep -q 'Correlator running: yes' "$LOG_DIR/rebuild-dry.log" || fail "the dry run did not see the running correlator"
ok "zero differences, with the correlator running"

step "correlate:rebuild --apply refuses while the correlator holds the lock"
before=$(db -c "SELECT md5(string_agg(i::text, '|' ORDER BY i::text)) FROM incidents i")
set +e
node --env-file=.env --import tsx tools/correlate-rebuild/src/cli.ts --apply --yes >"$LOG_DIR/rebuild-apply.log" 2>&1
code=$?
set -e
assert_eq "apply exit code" 2 "$code"
grep -q 'refusing to apply' "$LOG_DIR/rebuild-apply.log" || fail "no refusal message"
assert_eq "incidents unchanged" "$before" "$(db -c "SELECT md5(string_agg(i::text, '|' ORDER BY i::text)) FROM incidents i")"

# -------------------------------------------------------------------- API --

step "Read API on 127.0.0.1:${E2E_API_PORT}"
assert_eq "listening addresses" "127.0.0.1:${E2E_API_PORT}" "$(ss -ltnH "sport = :${E2E_API_PORT}" | awk '{print $4}' | sort -u | paste -sd,)"
assert_eq "healthz without a key" '{"ok":true}' "$(curl -s "$API/healthz")"
assert_eq "no key" "401" "$(curl -s -o /dev/null -w '%{http_code}' "$API/v1/incidents")"
assert_eq "wrong key" "401" "$(curl -s -o /dev/null -w '%{http_code}' -H 'x-api-key: wrong' "$API/v1/incidents")"
assert_eq "POST" "405" "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H @<(printf 'x-api-key: %s\n' "$API_READ_KEY") "$API/v1/incidents")"
assert_eq "malformed id" "400" "$(curl -s -o /dev/null -w '%{http_code}' -H @<(printf 'x-api-key: %s\n' "$API_READ_KEY") "$API/v1/incidents/not-a-uuid")"
assert_eq "limit=100000 is clamped" "200" "$(api '/v1/incidents?limit=100000' | jq -r .limit)"
assert_eq "listed incidents (merged left out)" "$(db -c "SELECT count(*) FROM incidents WHERE merged_into IS NULL")" "$(api '/v1/incidents?limit=200' | jq '.items | length')"
assert_eq "kill-chain via the API: score, factor sum, detections, tree" "100 100 9 1:true>214>217,218,220,221,222" \
  "$(api "/v1/incidents/$KC_ID" | jq -r '"\(.risk_score) \([.risk_factors[].points] | add) \(.detections | length) \(.process_tree.roots[0] | "\(.pid):\(.stub)>\(.children[0].pid)>\([.children[0].children[].pid] | map(tostring) | join(","))")"')"
assert_eq "merged incident via the API" "id,merged_into $LB_FIRST" "$(api "/v1/incidents/$LB_SECOND" | jq -r '"\(keys | join(",")) \(.merged_into)"')"
grep -q "$API_READ_KEY" "$LOG_DIR"/*.log && fail "the API key appears in a log"
ok "the API key appears in no log"

# --------------------------------------------------------------- shutdown --

step "Stopping services cleanly"
for name in api correlator watcher worker ingest; do stop "$name"; done
for f in api correlator ingest worker watcher; do
  grep -q '"msg":"shutdown complete"' "$LOG_DIR/$f.log" || fail "$f did not shut down cleanly"
done
ok "api, correlator, watcher, worker and ingest logged 'shutdown complete'"

RESULT=0
printf '\nE2E PHASE 3 PASSED\n'
