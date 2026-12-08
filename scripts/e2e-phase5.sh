#!/usr/bin/env bash
# End-to-end check of Phase 5 against the real kind cluster and the whole stack, including
# a real responder that changes the cluster.
#
# From a clean state (its OWN database kubeshield_e2e5, stream prefix e2e5:, ports ingest
# 4014, API 4114, web 3200) and its own test pods in the payments namespace, which it
# deletes at the end, it:
#   1. runs the Phase 1 to 4 end-to-end scripts (SKIP_EARLIER=1 leaves them out);
#   2. proves the cluster enforces NetworkPolicy, then runs a kill-chain on a target pod;
#   3. runs the browser tests: request, approval, undo, roles, themes, keyboard, offline;
#   4. isolates and undoes through the web routes with traffic proof at each stage, once
#      with execution off, and runs the sixteen drills.
# About 25 minutes. KEEP=1 keeps the database.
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

if [ "${SKIP_EARLIER:-0}" != 1 ]; then
  step "Phase 1 to 4 end-to-end scripts"
  for earlier in e2e e2e-phase2 e2e-phase3 e2e-phase4; do
    bash "scripts/$earlier.sh" >"$LOG_DIR/$earlier.log" 2>&1 || fail "scripts/$earlier.sh failed"
    ok "$earlier: $(grep -E 'PASSED' "$LOG_DIR/$earlier.log" | tail -1)"
  done
fi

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
pod_yaml() { # name command-json [extra container lines]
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
${3:-}
YAML
}
# The target serves HTTP on 8080 (health-probed by the kubelet) and echoes lines on 9090.
PROBES='      livenessProbe: { httpGet: { path: /, port: 8080 }, periodSeconds: 5, failureThreshold: 3 }
      readinessProbe: { httpGet: { path: /, port: 8080 }, periodSeconds: 5 }'
pod_yaml "$TARGET" '["sh", "-c", "mkdir -p /tmp/www && echo ok > /tmp/www/index.html && (nc -lk -p 9090 -e /bin/cat &) && exec httpd -f -p 8080 -h /tmp/www"]' "$PROBES" | k apply -f - >/dev/null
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

# ---- the web routes ----
drill() { printf '   DRILL %s PASS: %s\n' "$1" "$2"; }
sign_in() { # who email [extra curl arguments]; prints the status
  local who=$1 email=$2
  shift 2
  curl -s -o "$LOG_DIR/body" -w '%{http_code}' -c "$LOG_DIR/jar-$who" -H "origin: $W" -H 'content-type: application/json' "$@" \
    --data-binary @<(jq -n --arg e "$email" --arg p "$PASSWORD" '{email: $e, password: $p}') "$W/api/session"
}
call() { # who method path [json]; sets CODE and BODY
  CODE=$(curl -s -o "$LOG_DIR/body" -w '%{http_code}' -b "$LOG_DIR/jar-$1" -X "$2" -H "origin: $W" -H 'content-type: application/json' ${4:+--data-binary "$4"} "$W$3")
  BODY=$(cat "$LOG_DIR/body")
}
expect_code() { [ "$CODE" = "$1" ] || fail "$2: expected HTTP $1, got $CODE $BODY"; }
row() { db -c "SELECT $2 FROM response_requests WHERE id = '$1'"; }
wait_status() { # id status [seconds]
  for _ in $(seq 1 $((${3:-40} * 4))); do
    [ "$(row "$1" status)" = "$2" ] && return 0
    sleep 0.25
  done
  fail "request $1: expected status $2, it is $(row "$1" "status || ' ' || coalesce(plan_error::text, result::text, '')")"
}
new_request() { # who incident kind -> id (in ID)
  call "$1" POST /api/responses "$(jq -n --arg i "$2" --arg k "$3" '{incidentId: $i, kind: $k, reason: "end to end: credential theft in progress"}')"
  expect_code 201 "create $3"
  ID=$(jq -r .id <<<"$BODY")
}
approve() { # who id [pod]; sets CODE and BODY
  call "$1" POST "/api/responses/$2/approve" "$(jq -n --arg c "${3:-$TARGET}" '{confirm: $c}')"
}
new_undo() { # who isolation-id -> id (in ID)
  call "$1" POST "/api/responses/$2/undo" '{"reason":"end to end: investigation is finished"}'
  expect_code 201 "create undo"
  ID=$(jq -r .id <<<"$BODY")
}
requests() { db -c "SELECT count(*) FROM response_requests"; }
ks_policies() { n get networkpolicy -l app.kubernetes.io/managed-by=kubeshield -o name | wc -l; }
labels_of() { n get pod "$1" -o jsonpath='{.metadata.labels}'; }
cluster_state() { echo "$(labels_of "$TARGET") $(n get networkpolicy -o jsonpath='{.items[*].metadata.name}')"; }

for who in viewer analyst admin admin2; do
  email_var="E2E_${who^^}"
  [ "$(sign_in "$who" "${!email_var}")" = 200 ] || fail "sign-in as $who failed"
done

step "Drill 11: probe, isolate, probe, undo, probe (with an open connection and health probes)"
start_responder true
BEFORE=$(cluster_state)
traffic open "before isolation"
PROBE_IP=$(n get pod "$PROBE" -o jsonpath='{.status.podIP}')
# One connection opened BEFORE isolating, sending a line a second and logging the echoes.
n exec "$PROBE" -- sh -c "nohup sh -c '(i=0; while true; do i=\$((i+1)); echo \$i; sleep 1; done) | nc $TARGET_IP 9090 > /tmp/echo.log' >/dev/null 2>&1 &"
sleep 4
echoes() { n exec "$PROBE" -- sh -c 'wc -l < /tmp/echo.log'; }
[ "$(echoes)" -ge 2 ] || fail "the long-lived connection did not echo"
RESTARTS_BEFORE=$(n get pod "$TARGET" -o jsonpath='{.status.containerStatuses[0].restartCount}')
new_request analyst "$INCIDENT" isolate
ISOLATE=$ID
wait_status "$ISOLATE" awaiting_approval
approve admin "$ISOLATE"
expect_code 200 "approve isolate"
wait_status "$ISOLATE" done
traffic blocked "while isolated (new connection)"
n exec "$TARGET" -- ping -c 1 -W 3 "$PROBE_IP" >/dev/null 2>&1 && fail "the isolated pod can still send traffic out"
ok "outgoing traffic from the isolated pod: blocked"
n exec "$TARGET" -- true || fail "the isolated pod cannot be inspected with exec"
ok "kubectl exec into the isolated pod still works"
a=$(echoes); sleep 10; b=$(echoes)
if [ "$b" -gt $((a + 3)) ]; then OPEN_CONNECTION="kept working ($a -> $b echoes in 10 s): this plugin does NOT cut connections opened before the policy"
else OPEN_CONNECTION="stopped ($a -> $b echoes in 10 s): connections opened before the policy are cut"; fi
ok "FINDING open connection: $OPEN_CONNECTION"
step "Watching the isolated pod's health probes for two minutes"
sleep 110
RESTARTS_AFTER=$(n get pod "$TARGET" -o jsonpath='{.status.containerStatuses[0].restartCount}')
READY=$(n get pod "$TARGET" -o jsonpath='{.status.containerStatuses[0].ready}')
ok "FINDING health probes after 2 min isolated: restarts $RESTARTS_BEFORE -> $RESTARTS_AFTER, ready=$READY"
n exec "$PROBE" -- sh -c 'pkill nc || killall nc' >/dev/null 2>&1 || true
new_undo analyst "$ISOLATE"
UNDO=$ID
wait_status "$UNDO" awaiting_approval
approve admin "$UNDO"
expect_code 200 "approve undo"
wait_status "$UNDO" done
traffic open "after undo"
assert_eq "cluster identical after undo (target labels and policy list)" "$BEFORE" "$(cluster_state)"
drill 11 "reaches, times out while isolated, reaches again after undo"
call viewer GET "/api/responses/$ISOLATE"
assert_eq "audit trail of the isolation" "requested,planned,approved,executing,done" "$(jq -r '[.trail[] | select(.event != "k8s_call") | .event] | join(",")' <<<"$BODY")"
assert_eq "who asked and who approved" "$E2E_ANALYST $E2E_ADMIN" "$(jq -r '[.trail[] | select(.event == "requested" or .event == "approved") | .actor_email] | join(" ")' <<<"$BODY")"
assert_eq "real Kubernetes writes recorded" "create,patch" "$(jq -r '[.trail[] | select(.event == "k8s_call" and .detail.dry_run == false and (.detail.verb == "create" or .detail.verb == "patch")) | .detail.verb] | join(",")' <<<"$BODY")"

step "Drills 1 to 4: who may do what"
new_request analyst "$INCIDENT" isolate
R=$ID
wait_status "$R" awaiting_approval
approve analyst "$R"
expect_code 404 "analyst approves"
assert_eq "status unchanged" awaiting_approval "$(row "$R" status)"
drill 1 "an analyst approving someone else's request got 404; status unchanged"
call analyst POST "/api/responses/$R/cancel"
expect_code 200 "cancel"

new_request admin "$INCIDENT" isolate
OWN=$ID
wait_status "$OWN" awaiting_approval
approve admin "$OWN"
expect_code 403 "own approval"
grep -q 'You asked for this, so someone else must approve it.' <<<"$BODY" || fail "no plain message"
sql=$(psql "$WEB_DATABASE_URL" -v ON_ERROR_STOP=1 2>&1 <<SQL || true
BEGIN;
SELECT set_config('kubeshield.actor_id', (SELECT requested_by::text FROM response_requests WHERE id = '$OWN'), true);
UPDATE response_requests SET status = 'approved', decided_by = requested_by WHERE id = '$OWN';
COMMIT;
SQL
)
grep -q 'only an admin who did not ask for it may decide' <<<"$sql" || fail "the database did not refuse: $sql"
assert_eq "status unchanged" awaiting_approval "$(row "$OWN" status)"
drill 2 "own approval: no button (browser test), 403 by API, and as ks_web in SQL: $(grep -o 'ERROR:.*' <<<"$sql" | head -1)"
call admin POST "/api/responses/$OWN/cancel"
expect_code 200 "cancel"

before=$(requests)
call viewer POST /api/responses "$(jq -n --arg i "$INCIDENT" '{incidentId: $i, kind: "isolate", reason: "a viewer trying anyway"}')"
expect_code 404 "viewer POST"
# (Pages are read whole first: `curl | grep -q` under pipefail can fail by itself.)
page_of() { curl -s -b "$LOG_DIR/jar-$1" "$W/app/incidents/$INCIDENT"; }
viewer_page=$(page_of viewer)
analyst_page=$(page_of analyst)
grep -q 'Responses for this incident' <<<"$viewer_page" || fail "the viewer was not served the incident page"
grep -q '>Respond<' <<<"$viewer_page" && fail "a viewer was served a Respond button"
grep -q '>Respond<' <<<"$analyst_page" || fail "the analyst page has no Respond button (the check above proves nothing)"
assert_eq "nothing inserted" "$before" "$(requests)"
drill 3 "a viewer is served no Respond button (an analyst is) and gets 404 on POST"

for extra in '"pod":"other"' '"namespace":"kube-system"'; do
  call analyst POST /api/responses "{\"incidentId\":\"$INCIDENT\",\"kind\":\"isolate\",\"reason\":\"trying to pick a target\",$extra}"
  expect_code 400 "extra key $extra"
done
assert_eq "nothing inserted" "$before" "$(requests)"
drill 4 "an added pod or namespace key got 400; nothing inserted"

step "Drill 6: execution off"
start_responder false
BEFORE=$(cluster_state)
new_request analyst "$INCIDENT" isolate
R=$ID
wait_status "$R" awaiting_approval
approve admin "$R"
expect_code 200 "approve"
wait_status "$R" simulated
assert_eq "cluster unchanged" "$BEFORE" "$(cluster_state)"
assert_eq "no real write in the trail" 0 "$(db -c "SELECT count(*) FROM response_audit WHERE request_id = '$R' AND event = 'k8s_call' AND detail->>'dry_run' = 'false' AND detail->>'verb' IN ('create','patch','delete')")"
traffic open "after a simulated isolation"
drill 6 "approved with RESPONSE_EXECUTE=false: simulated, no new NetworkPolicy, labels unchanged"
call analyst GET /api/responses
assert_eq "banner state" off "$(jq -r .responder.state <<<"$BODY")"
new_request analyst "$INCIDENT" alert
R=$ID
wait_status "$R" awaiting_approval
approve admin "$R"
expect_code 200 "approve alert"
wait_status "$R" done
grep -q '"msg":"response.alert"' "$LOG_DIR/responder.log" || fail "no response.alert line"
grep -q 'Acknowledged by' <<<"$(page_of viewer)" || fail "the incident does not show the acknowledgement"
ok "alert with execution off: done, response.alert logged, incident shows who acknowledged it"

step "Drill 5: the pod changes between approval and execution"
start_responder true
pod_yaml ks-e2e-bare '["sleep", "3600"]' | k apply -f - >/dev/null
cat <<YAML | k apply -f - >/dev/null
apiVersion: apps/v1
kind: Deployment
metadata: { name: ks-e2e-deploy, namespace: $NS }
spec:
  replicas: 1
  selector: { matchLabels: { app: ks-e2e-deploy } }
  template:
    metadata: { labels: { app: ks-e2e-deploy } }
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 1
      containers:
        - { name: main, image: $IMAGE, command: ["sleep", "3600"] }
YAML
n wait --for=condition=Ready pod/ks-e2e-bare --timeout=90s >/dev/null
n rollout status deployment/ks-e2e-deploy --timeout=90s >/dev/null
DEPLOY_POD=$(n get pod -l app=ks-e2e-deploy -o jsonpath='{.items[0].metadata.name}')
BARE_INCIDENT=$(incident_on "$NS/ks-e2e-bare")
DEPLOY_INCIDENT=$(incident_on "$NS/$DEPLOY_POD")
new_request analyst "$BARE_INCIDENT" isolate
BARE=$ID
new_request analyst "$DEPLOY_INCIDENT" isolate
DEP=$ID
wait_status "$BARE" awaiting_approval
wait_status "$DEP" awaiting_approval
stop_responder
approve admin "$BARE" ks-e2e-bare
expect_code 200 "approve bare"
approve admin "$DEP" "$DEPLOY_POD"
expect_code 200 "approve deploy"
n delete pod ks-e2e-bare --grace-period=1 >/dev/null
pod_yaml ks-e2e-bare '["sleep", "3600"]' | k apply -f - >/dev/null
n delete pod "$DEPLOY_POD" --grace-period=1 >/dev/null
n wait --for=condition=Ready pod/ks-e2e-bare --timeout=90s >/dev/null
n rollout status deployment/ks-e2e-deploy --timeout=90s >/dev/null
start_responder true
wait_status "$BARE" failed
wait_status "$DEP" failed
assert_eq "recreated under the same name" pod_replaced "$(row "$BARE" "result->>'code'")"
assert_eq "Deployment replacement (new name)" pod_not_found "$(row "$DEP" "result->>'code'")"
assert_eq "no policy made" 0 "$(ks_policies)"
grep -q quarantine <<<"$(n get pod -l app=ks-e2e-deploy -o jsonpath='{.items[*].metadata.labels}') $(labels_of ks-e2e-bare)" && fail "a label was added"
drill 5 "same name, new UID: failed pod_replaced; Deployment replacement: failed pod_not_found; no policy, no label"

step "Drill 7: the wrong identity"
set +e
RESPONDER_KUBECONFIG="$HOME/.kube/config" timeout 90 node --env-file=.env --import tsx services/responder/src/main.ts >"$LOG_DIR/admin-identity.log" 2>&1
code=$?
set -e
assert_eq "responder with the admin kubeconfig exits" 1 "$code"
wrong=$(grep -c '^WRONG' "$LOG_DIR/admin-identity.log")
grep -q 'WRONG  must be no  is yes  delete pods in payments' "$LOG_DIR/admin-identity.log" || fail "no table printed"
forbidden=$(kubectl --kubeconfig "${RESPONDER_KUBECONFIG:-.kube/kubeshield-responder.kubeconfig}" -n "$NS" delete pod ks-e2e-bare 2>&1 || true)
grep -q 'Forbidden' <<<"$forbidden" || fail "delete pod was not Forbidden: $forbidden"
n get pod ks-e2e-bare >/dev/null || fail "the pod is gone"
drill 7 "admin kubeconfig: exit 1, table with $wrong rows marked WRONG; responder kubeconfig delete pod: Forbidden"

step "Drill 8: another policy allows traffic"
cat <<YAML | k apply -f - >/dev/null
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: ks-e2e-allow, namespace: $NS }
spec:
  podSelector: { matchLabels: { app: $TARGET } }
  ingress: [{}]
YAML
new_request analyst "$INCIDENT" isolate
R=$ID
wait_status "$R" invalid
assert_eq "reason" partial_isolation "$(row "$R" "plan_error->>'code'")"
grep -q 'ks-e2e-allow' <<<"$(row "$R" "plan_error->>'message'")" || fail "the policy is not named"
drill 8 "invalid: $(row "$R" "plan_error->>'message'")"
n delete networkpolicy ks-e2e-allow >/dev/null

step "Drill 9: an incident on a kube-system pod"
SYSTEM_POD=$(k -n kube-system get pod -l k8s-app=kube-dns -o jsonpath='{.items[0].metadata.name}')
SYSTEM_INCIDENT=$(incident_on "kube-system/$SYSTEM_POD")
new_request analyst "$SYSTEM_INCIDENT" isolate
R=$ID
wait_status "$R" invalid
assert_eq "reason" namespace_not_allowed "$(row "$R" "plan_error->>'code'")"
assert_eq "cluster calls in the trail" 0 "$(db -c "SELECT count(*) FROM response_audit WHERE request_id = '$R' AND event = 'k8s_call'")"
drill 9 "kube-system isolate: invalid namespace_not_allowed, no cluster call"

step "Drill 10: crash right after the policy is created"
BEFORE=$(cluster_state)
new_request analyst "$INCIDENT" isolate
R=$ID
wait_status "$R" awaiting_approval
start_responder true "NODE_ENV=test RESPONDER_TEST_CRASH_AFTER=policy"
approve admin "$R"
expect_code 200 "approve"
pid=$(cat "$RESPONDER_PIDFILE")
for _ in $(seq 1 120); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
kill -0 "$pid" 2>/dev/null && fail "the responder did not crash"
assert_eq "left behind" "executing" "$(row "$R" status)"
assert_eq "policies after the crash" 1 "$(ks_policies)"
grep -q quarantine <<<"$(labels_of "$TARGET")" && fail "the label was added before the crash"
traffic open "after the crash (a policy alone selects nothing)"
start_responder true
wait_status "$R" done 60
assert_eq "policies after resuming" 1 "$(ks_policies)"
assert_eq "label added once" 1 "$(db -c "SELECT count(*) FROM response_audit WHERE request_id = '$R' AND event = 'k8s_call' AND detail->>'verb' = 'patch' AND detail->>'dry_run' = 'false'")"
assert_eq "resumed" true "$(row "$R" "result->>'resumed'")"
traffic blocked "after resuming"
drill 10 "killed after creating the policy; restarted: done, exactly one policy, label added once"
new_undo analyst "$R"
U=$ID
wait_status "$U" awaiting_approval
approve admin "$U"
wait_status "$U" done
assert_eq "cluster identical again" "$BEFORE" "$(cluster_state)"

step "Drill 12: the audit cannot be rewritten"
for url in "$WEB_DATABASE_URL" "$RESPONDER_DATABASE_URL"; do
  role=$(sed -E 's|^postgres://([^:]+):.*|\1|' <<<"$url")
  for statement in "UPDATE response_audit SET event = 'approved'" "DELETE FROM response_audit"; do
    out=$(psql "$url" -v ON_ERROR_STOP=1 -c "$statement" 2>&1 || true)
    grep -q 'permission denied' <<<"$out" || fail "$role could run: $statement ($out)"
    ok "$role: $statement -> permission denied"
  done
done
drill 12 "UPDATE and DELETE on response_audit as ks_web and ks_responder: permission denied every time"

step "Drill 15: two admins approve at the same moment"
new_request analyst "$INCIDENT" alert
R=$ID
wait_status "$R" awaiting_approval
racers=()
for who in admin admin2; do
  curl -s -o /dev/null -w '%{http_code}\n' -b "$LOG_DIR/jar-$who" -X POST -H "origin: $W" -H 'content-type: application/json' --data-binary '{}' "$W/api/responses/$R/approve" >"$LOG_DIR/race-$who" &
  racers+=($!)
done
wait "${racers[@]}"
assert_eq "the two answers" "200 409" "$(cat "$LOG_DIR/race-admin" "$LOG_DIR/race-admin2" | sort | tr '\n' ' ' | sed 's/ $//')"
assert_eq "approval rows" 1 "$(db -c "SELECT count(*) FROM response_audit WHERE request_id = '$R' AND event = 'approved'")"
drill 15 "one 200, one 409, one approval row"

step "Drill 14: a request past its time limit (1 minute here)"
export RESPONSE_REQUEST_TTL_MINUTES=1
start_responder true
new_request analyst "$INCIDENT" isolate
R=$ID
wait_status "$R" awaiting_approval
wait_status "$R" expired 90
approve admin "$R"
expect_code 409 "approve an expired request"
assert_eq "status" expired "$(row "$R" status)"
drill 14 "expired after the TTL; approving it got 409"
export RESPONSE_REQUEST_TTL_MINUTES=30
drill 16 "responder stopped: request stayed in planning with the offline banner, continued after restart (browser test above)"

step "Drill 13: sign-in limits"
n_ip=0
for i in $(seq 1 20); do
  code=$(sign_in spray "nobody$i-${TAG}@e2e.test" -H "x-forwarded-for: 203.0.113.$i")
  [ "$code" = 401 ] || fail "failed sign-in $i answered $code"
  n_ip=$i
done
code=$(sign_in spray "nobody21-${TAG}@e2e.test")
assert_eq "the 21st from one address" 429 "$code"
code=$(sign_in spray "$E2E_VIEWER" -H 'x-forwarded-for: 198.51.100.7')
assert_eq "a forged X-Forwarded-For from an untrusted address" 429 "$code"
code=$(sign_in second "$E2E_VIEWER" --interface 127.0.0.2)
assert_eq "sign-in from a second address (127.0.0.2)" 200 "$code"
assert_eq "addresses stored for the failures" "127.0.0.1" "$(db -c "SELECT string_agg(DISTINCT ip, ',') FROM login_attempts WHERE NOT succeeded")"
grep -q 'many_failed_sign_ins' "$LOG_DIR/web.log" || fail "no global warning in the web log"
drill 13 "$n_ip refused sign-ins then 429; forged header ignored; second address works; global warning logged at 15"

step "Ending clean"
assert_eq "KubeShield policies left" 0 "$(ks_policies)"
traffic open "at the end"
printf '   FINDING open connection: %s\n   FINDING health probes: restarts %s -> %s, ready=%s\n' "$OPEN_CONNECTION" "$RESTARTS_BEFORE" "$RESTARTS_AFTER" "$READY"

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
