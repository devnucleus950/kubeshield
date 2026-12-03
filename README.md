# KubeShield

A Kubernetes runtime security platform, built in phases.

- **Phase 1** built the data pipeline: Falco-style security events go through an API and a
  queue into Postgres, exactly once.
- **Phase 2** (this version) teaches the pipeline what it stores. Every event gets the
  identity of the workload it came from (Deployment, namespace, node, service account),
  and a rule engine turns raw events into **detections**: a category, an attack stage, a
  score from 0 to 100 and a plain-language reason. A watcher also reports risky pod
  settings (privileged, host mounts, host network and more) as events of their own.

```
 simulator ──HTTP──▶ ingest API ──XADD──▶ Redis Stream ──▶ worker ──────────────▶ Postgres
 (stands in          (2 API keys:         (events:raw,       1. enrich: one lookup   events
  for Falco)          origin comes         group "workers")      in workloads tables  + detections
                      from the key)                          2. run the rules
                         ▲                                   3. store event and
                         │ K8S Config: events                    detections together
                         │ (watcher key)
 kind cluster ──watch──▶ k8s watcher ──────────────────────────────────────────────▶ workloads,
 (read-only identity)    (pods, ReplicaSets; configuration checks)                    workload_containers
```

The worker never talks to Kubernetes: it reads the `workloads` tables the watcher keeps
current. Real Falco (Phase 6) will replace only the simulator.

## Run it

You need **Node.js 20.6 or newer**, **Docker** with the compose plugin, and for Phase 2
**kind** and **kubectl** (install both from their official sites; the scripts also look in
`~/.local/bin`). `psql`, `redis-cli` and `jq` are optional, for poking around.

```bash
git clone https://github.com/devnucleus950/kubeshield.git && cd kubeshield
npm install
npm run env:init              # creates .env with random API keys and a database password
docker compose up -d --wait   # Redis and Postgres, both healthy
npm run db:migrate            # creates the tables (safe to run again)
npm run k8s:up                # kind cluster + 4 demo workloads + the watcher's read-only login (first run: a few minutes)
npm run dev                   # ingest API, worker and k8s watcher (Ctrl+C stops all three)
```

Within seconds the watcher reports the three risky demo pods. In a second terminal:

```bash
npm run inspect -- workloads                     # what the watcher knows: pods, owners, container IDs
npm run inspect -- detections                    # scored detections, newest first

POD=$(kubectl --context kind-kubeshield get pod -n payments -l app=payments -o jsonpath='{.items[0].metadata.name}')
npm run sim -- --scenario shell-attack --pod payments/$POD   # an attack aimed at the real pod
npm run inspect -- detections                    # now with workload payments, stage and reason
npm run inspect -- explain <event_id>            # why did this score 80?
```

Without a cluster, `npm run dev` skips the watcher with a warning and everything else works
as in Phase 1 (events are stored as `missing` or `not_applicable` instead of enriched).

To check everything at once: `npm run e2e` (Phase 1 pipeline) and `npm run e2e:phase2`
(the whole Phase 2 flow against the cluster). Both use their own database, stream prefix
and port, so they never touch your data.

## The demo cluster

`k8s/` describes a two-node kind cluster and four deliberately chosen workloads:

| Workload | Namespace | What is wrong with it | Expected checks |
| --- | --- | --- | --- |
| `payments` | payments | Nothing: non-root, no privilege escalation, all capabilities dropped, read-only root, limits, its own service account without a token | none |
| `legacy-batch` | batch | `privileged: true` | privileged, root_or_privesc, no_limits |
| `node-agent` (DaemonSet) | platform | mounts the node's `/var/run/docker.sock`, `hostNetwork: true` | sensitive_host_path, host_namespaces |
| `old-cache` | legacy | `busybox:latest`, root, no limits, default service account with token | root_or_privesc, unpinned_image, no_limits, default_sa_token |

The exact list lives in `k8s/demo/expected-checks.json`; a test checks the manifests
against it and the Phase 2 e2e checks the running cluster against it. `payments` and
`platform` are **protected** namespaces (`PROTECTED_NAMESPACES`): detections there score 10 more.

| Command | What it does |
| --- | --- |
| `npm run k8s:up` | Creates the cluster if missing, applies namespaces, the watcher's RBAC and the demos, waits until Ready, writes the watcher kubeconfig. Safe to run again |
| `npm run k8s:down` | Deletes the cluster and the watcher kubeconfig. Safe when there is none |
| `npm run k8s:watcher-kubeconfig` | A fresh watcher login. Its token expires after **8 hours**; the watcher then logs a message naming this command |

Every script uses `--context kind-kubeshield` and refuses to run if that context does not
exist, so nothing here can touch another cluster.

## What happens to an event

1. **Ingest** rejects bodies over 1 MB (413) and checks `x-api-key` in constant time
   against two keys. `INGEST_API_KEY` is for runtime senders (Falco, the simulator);
   `INGEST_WATCHER_KEY` is for the watcher and may only send `K8S Config:` events (403
   otherwise), so a leaked watcher key cannot fake an attack. The key used decides the
   event's `origin`; nothing in the body can.
2. It validates every event, gives each a UUID and writes them to `events:raw` in one
   pipeline, with the origin. **Only after Redis confirms does it answer 202**; with Redis
   down it answers 503 with `Retry-After`.
3. The **worker** reads batches of up to 50 and normalizes them. It reads the watcher's
   `ks.pod_uid` field only on watcher events.
4. It **enriches the whole batch with one query**: the 12-character container ID Falco
   sends (or the watcher's pod UID) is looked up in `workload_containers` and `workloads`.
   Each event becomes `enriched`, `missing` (container known to Falco, not yet to the
   watcher) or `not_applicable` (no container, such as a host event). The workload details
   are **copied onto the event**: pods are disposable, investigations are not.
5. It runs the **rules** on a snapshot of the current rule set, then inserts the events
   with `ON CONFLICT (event_id) DO NOTHING RETURNING event_id` and the detections of the
   newly inserted events only, **in one transaction**. A redelivered message creates
   neither a duplicate event nor duplicate detections.
6. **Only after the commit** does it acknowledge (`XACK`) the batch.

If the rule engine throws on an event, the event is stored anyway, without detections,
with `detected_at` empty and an error naming the event and rule. Storage never depends on
the rules.

**Backfill** runs every 30 seconds in the worker (safe with several workers: `FOR UPDATE
SKIP LOCKED`). It looks `missing` events from the last 10 minutes up again and, when the
pod is now known, fills in the workload and **rescores** their detections (the
privileged-workload modifier may now apply). After 10 minutes an event stays `missing`.
It also runs the rules on events that have none yet (`detected_at` empty) once they are a
minute old.

## Detection rules

`rules/detections.yaml` holds 20 rules: 12 for runtime activity (`KS-RT-001` to `012`:
shells, download tools, programs run from `/tmp`, credential files, the service account
token, public and backdoor-port connections, privileged launches, cron, system binaries,
`/etc` writes, Kubernetes API contact) and 8 for pod configuration (`KS-CFG-001` to `008`).

```yaml
- id: KS-RT-004
  version: 1
  name: Sensitive credential file read
  category: sensitive_file_access
  stage: credential_access          # a MITRE ATT&CK tactic, or posture
  technique: T1003.008              # only IDs checked on attack.mitre.org
  base_score: 70
  applies_to: runtime               # runtime | k8s-watch | any
  when:
    all:
      - { field: file_path, op: in_glob, value: [/etc/shadow, /etc/gshadow, /etc/sudoers, /root/.ssh/**, /home/*/.ssh/**] }
      - { not: { field: proc_name, op: in, value: [sshd] } }
  modifiers:
    - { when: { field: namespace_protected, op: eq, value: true }, add: 10, label: protected namespace }
    - { when: { field: workload_privileged, op: eq, value: true }, add: 10, label: privileged workload }
  reason: "{proc_name} read {file_path} in {workload_name} ({namespace})."
```

- **Rules are data, never code.** The operators are fixed: `eq`, `neq`, `in`, `not_in`,
  `contains`, `prefix`, `glob`, `in_glob`, `exists`, `gt`, `gte`, `lt`, `lte`,
  `is_public_ip`, `in_cidr`, combined with `all`, `any`, `not` (at most 4 levels). There is
  no regular-expression operator, on purpose: a bad regex can freeze the worker.
- **Fields come from a fixed list** (the event columns, the enrichment columns, `tags`,
  and `namespace_protected`). An unknown field, operator, placeholder or a typo makes the
  whole file invalid, and the error names the rule and the field.
- **Missing data never matches.** Use `not` to say "absent or different".
- **Score** = base + every modifier that applies, kept within 0 to 100. The
  `score_breakdown` always adds up to the final score. Severity: low 0 to 24, medium 25 to
  49, high 50 to 74, critical 75 to 100.
- **Reasons are filled safely**: values come from inside possibly compromised containers,
  so control and invisible characters are removed and each value is cut to 200 characters.
- Falco rule names are listed once, under `rule_aliases` at the top of the file. In Phase 6
  you compare them with the real Falco rules and edit only that list.
- Every rule has a test case that must fire and a near-miss that must not
  (`packages/detection/src/fixtures/`); a test fails if a rule lacks either.

**Hot reload.** The worker checks both rule files every 5 seconds. A valid edit replaces
the rules at once, without a restart; a broken one is logged with the rule and field and
ignored, and the previous rules keep running. Files are limited to 1 MB and 500 rules.

**Suppressions** (`rules/suppressions.yaml`, empty to start) are scoped, expiring
exceptions: each names its rules, a scope (at least one of namespace, workload name,
image: no global suppressions), a reason, who added it and when, and an expiry at most 90
days later. A suppressed detection is **still stored**, marked suppressed, and shown by
`inspect`. Expired entries are ignored with a warning. Suppressions are checked against
the current clock when an event is processed, so replaying old events after a suppression
expired gives unsuppressed detections. That is intended.

**Replay** shows what a rule change would do to stored events before you trust it:
`npm run inspect -- replay [--since 1h] [--rule KS-RT-004]` prints the detections that
would be added, removed or rescored (first 20 examples), and writes nothing. Add `--apply`
to write the changes in one transaction; it refuses broken rule files and never touches
the events table. Replay uses the enrichment stored on each event.

## The k8s watcher

`services/k8s-watcher` is the only part that talks to Kubernetes, with its own
**read-only** identity (`k8s/rbac/watcher.yaml`: `get`, `list`, `watch` on pods and
ReplicaSets, nothing else) and its own short-lived kubeconfig, never your admin one.

- It runs **informers** (a list, then a watch that pushes every change, with a local
  cache) for pods and ReplicaSets, and follows owner references
  (Pod → ReplicaSet → Deployment; DaemonSet, StatefulSet, Job and Node owners directly).
- It stores pods in `workloads` and their containers in `workload_containers`. Deleted
  pods get `deleted_at` and are kept, so later events still enrich. On start it marks pods
  that vanished while it was off.
- It copies an **allowlist** of fields only. It never reads environment variables,
  commands, arguments, annotations or secret and configMap volumes, which routinely hold
  passwords; a test with fake secrets proves none of them comes out.
- It runs 8 **configuration checks** on every pod add and update and reports each
  violation once, as a `K8S Config: <check>` event with the watcher key. The memory of what
  was reported (`emitted_violations`) survives restarts. On 503 or a network error it
  retries with backoff; on 400 or 403 it logs the check and drops it.
- If the Kubernetes API is unreachable it reconnects with backoff and logs each attempt;
  it never exits. A 401 or 403 means the 8-hour token expired: run
  `npm run k8s:watcher-kubeconfig`. Every minute it logs one status line.

**A trade-off to know.** Configuration checks are skipped in
`CONFIG_CHECK_SKIP_NAMESPACES` (default `kube-system,kube-public,kube-node-lease,local-path-storage`),
because kind's own components legitimately run privileged and on the host network. The
cost: a malicious privileged pod created in `kube-system` would raise no configuration
violation. Pods there are still stored, so their runtime events are still enriched and
detected. For a strict mode, set the variable to an empty value.

## Simulator

`npm run sim -- --scenario <name> [options]`

| Scenario | Events | What it models | Detections (verified) |
| --- | --- | --- | --- |
| `baseline` | 20 to 50 | Harmless low-priority noise across 3 pods | none |
| `shell-attack` | 4 | Shell, a download tool, `/etc/shadow` read, outbound connection on port 4444 | 6: KS-RT-001, 002 (twice), 004, 006, 007 |
| `privileged-container` | 1 | A container started in privileged mode | KS-RT-008 |
| `file-tamper` | 3 | A write under `/etc`, a system binary replaced, a cron file | KS-RT-011, 010, 009 |
| `burst` | 500 | One low-priority event type at high speed (100 per second by default) | none |
| `malformed` | 6 | Six invalid payloads, all rejected (400, or 413 for the oversized one) | nothing stored |

| Option | Default | Meaning |
| --- | --- | --- |
| `--pod <ns>/<name>` | | Aim at a real pod the watcher knows: its namespace, pod name, container, image and real container ID, so the events enrich like real ones. Reads `DATABASE_URL` |
| `--container-id <12 hex>` | | Use this container ID (overrides the one `--pod` found) |
| `--target` | `http://127.0.0.1:4000` | Ingest API base URL |
| `--api-key` | `INGEST_API_KEY` from `.env` | Sent as the `x-api-key` header |
| `--count` | 1 | Run the scenario this many times, each on a new pod |
| `--rate` | natural timing | Events per second (`burst` defaults to 100). The `time` in each event still shows the intended offset |
| `--seed` | random | Same seed gives the same pod names, IPs and process ids |
| `--namespace` | `production` | Kubernetes namespace written into the events |
| `--dry-run` | off | Print the events as JSON instead of sending them |

## Inspect

`npm run inspect -- <command> [options]`; add `--json` to any command.

| Command | Shows |
| --- | --- |
| `events` | Time, rule, origin, namespace and pod, workload, enrichment status. `--limit`, `--namespace`, `--pod`, `--status missing` |
| `detections` | Time, score, severity, rule, stage, workload, suppression and reason (cut to 80 characters unless `--full`). `--limit`, `--min-score`, `--stage`, `--rule`, `--suppressed` |
| `workloads` | Namespace, pod, owner, node, privileged, container IDs, live or deleted. `--namespace`, `--deleted` |
| `explain <event_id>` | One event in full, its workload, every detection with its complete score breakdown and reason |
| `replay` | See above. `--since`, `--rule`, `--dry-run` (default), `--apply` |

## Configuration

Everything comes from environment variables, validated at startup. A missing or malformed
value stops the process with a message naming it. `.env.example` lists every setting with
safe local defaults, and `.env` (git-ignored) is loaded with Node's `--env-file` flag.

| Variable | Default | Used by |
| --- | --- | --- |
| `INGEST_HOST`, `INGEST_PORT` | `127.0.0.1`, `4000` | ingest |
| `INGEST_API_KEY` | generated by `npm run env:init` | ingest, simulator |
| `INGEST_WATCHER_KEY` | generated by `npm run env:init` (must differ from the other key) | ingest, k8s watcher |
| `REDIS_URL` | `redis://127.0.0.1:6379` | ingest, worker |
| `DATABASE_URL` | `postgres://kubeshield:<password>@127.0.0.1:5433/kubeshield` | ingest, worker, watcher, migrate, inspect, simulator `--pod` |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | `kubeshield`, generated, `kubeshield` | docker compose |
| `STREAM_MAXLEN` | `100000` | ingest (approximate cap on the stream) |
| `WORKER_BATCH_SIZE`, `WORKER_MAX_DELIVERIES` | `50`, `5` | worker |
| `WORKER_BLOCK_MS`, `WORKER_RECLAIM_IDLE_MS`, `WORKER_RECLAIM_INTERVAL_MS` | `5000`, `60000`, `30000` | worker (optional tuning) |
| `RULES_FILE`, `SUPPRESSIONS_FILE` | `rules/detections.yaml`, `rules/suppressions.yaml` (from the repository root) | worker, inspect |
| `PROTECTED_NAMESPACES` | `payments,platform` | worker, inspect |
| `WORKER_RULES_POLL_MS`, `WORKER_BACKFILL_INTERVAL_MS` | `5000`, `30000` | worker (optional) |
| `WATCHER_KUBECONFIG` | `.kube/watcher.kubeconfig` (git-ignored) | k8s watcher |
| `INGEST_URL` | `http://127.0.0.1:4000` | k8s watcher |
| `CONFIG_CHECK_SKIP_NAMESPACES` | `kube-system,kube-public,kube-node-lease,local-path-storage` | k8s watcher |
| `LOG_LEVEL` | `info` | all |

Postgres is on host port **5433** (not 5432) so it never clashes with a Postgres installed
on your machine. Redis, Postgres, ingest and the kind API server listen on `127.0.0.1` only.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Ingest, worker and k8s watcher together, restarting on code changes |
| `npm run db:migrate` | Applies new files from `db/migrations/` (safe to run repeatedly) |
| `npm run db:count` | Shows how many events are stored, by rule and priority |
| `npm run sim -- ...` | The simulator |
| `npm run inspect -- ...` | Look at events, detections, workloads; explain; replay |
| `npm run k8s:up`, `k8s:down`, `k8s:watcher-kubeconfig` | The local cluster (above) |
| `npm run test:unit` | Fast tests, no Docker needed |
| `npm test` | All tests; needs `docker compose up -d`. Uses a separate `kubeshield_test` database |
| `npm run e2e` | The Phase 1 pipeline end to end, against its own database, port and stream prefix |
| `npm run e2e:phase2` | Phase 2 end to end against the kind cluster (creates it if missing) |
| `npm run build` | Type-checks every package (`tsc -b`, strict mode) |
| `npm run env:init` | Creates `.env` with generated secrets; on an existing `.env` it only adds missing keys |

## Breaking it on purpose

Both phases were tested by breaking things while the stack ran. Phase 1: a stopped or
killed worker, a Postgres or Redis outage, poison messages and a 500 per second load lost
nothing and duplicated nothing. Phase 2:

| Drill | Result |
| --- | --- |
| Kubernetes API down 30 s | Watcher logged reconnect attempts 1 to 7 (backoff to 30 s), never crashed, resumed updating workloads |
| Broken rules file | Error naming the rule and field within 3 s; old rules kept detecting; the fix applied within 2 s |
| Event before the workload is known | Events stored `missing`, enriched and rescored by backfill about 25 s after the watcher started |
| Watcher restarted three times | No new violation events; `emitted_violations` unchanged |
| Expired and 120-day suppressions | The first ignored with a warning naming it; the second rejected the file |
| Least privilege | The watcher identity cannot delete or create pods, read secrets or exec; `get secrets` is Forbidden |
| Pod deleted, then events with its old container ID | Still enriched from the retained row |

## Repository layout

```
packages/shared/      schemas, normalize(), config parser, stream names, workload and detection types
packages/detection/   the rule engine: plain objects in, detections out (no Redis, Postgres or Kubernetes)
services/ingest/      the HTTP API (app.ts builds it, server.ts listens)
services/worker/      consumer loop, reclaim, enrichment, detection, rule hot reload, backfill
services/k8s-watcher/ informers, owner resolution, workload store, configuration checks, emitter
tools/simulator/      the six scenarios and the CLI (--pod, --container-id)
tools/inspect/        events, detections, workloads, explain, replay
tools/migrate/        the tiny SQL migration runner and db:count
db/migrations/        numbered .sql files (001 events, 002 workloads, 003 enrichment, 004 detections, 005 emitted_violations)
rules/                detections.yaml and suppressions.yaml
k8s/                  kind cluster, namespaces, demo workloads, the watcher's RBAC
scripts/              dev.mjs, e2e.sh, e2e-phase2.sh, init-env.sh, k8s-up.sh, k8s-down.sh, watcher-kubeconfig.sh
```

Services and tools import from `shared` (and `detection`), never from each other. Only the
k8s watcher imports the Kubernetes client.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `permission denied` talking to Docker | Log out and back in after being added to the `docker` group |
| `node`, `kind` or `kubectl: command not found` in a new terminal | Open a new terminal after logging in again; check `~/.bashrc` loads nvm and `~/.profile` adds `~/.local/bin` |
| `port is already allocated` | Something uses 6379 or 5433. Find it with `sudo ss -ltnp`, or change the host port in `docker-compose.yml` and `.env` |
| `Invalid configuration ...` on startup | The message names the variable; fix it in `.env` (`npm run env:init` adds missing keys) |
| Postgres rejects the password after you regenerated `.env` | The database volume keeps the first password. `docker compose down -v` (deletes the data) and start again |
| kind fails or pods crash with "too many open files" | Raise the inotify limits (see the kind "known issues" page): `sudo sysctl fs.inotify.max_user_watches=524288 fs.inotify.max_user_instances=512` |
| Pod stuck in `ImagePullBackOff` | `docker pull` the image, then `kind load docker-image <image> --name kubeshield` |
| Watcher logs that the API refused its token | The 8-hour token expired: `npm run k8s:watcher-kubeconfig` |
| An event stays `missing` | Its container ID is unknown to the watcher. Compare `npm run inspect -- workloads` with the event's `container_id` (the first 12 characters after `containerd://`) |
| `owner_kind` is `Node` for some pods | Expected: control-plane static pods are owned by their node |
| Cluster looks broken after a reboot | `npm run k8s:down && npm run k8s:up` |
| Everything is slow or failing | Run `docker compose ps` first. Half of all errors are "the database is not running" |

## Not in Phase 2

Grouping detections into incidents, process trees and timelines (Phase 3), the dashboard
and logins (Phase 4), alerts and automated responses (Phase 5), real Falco and the platform
running inside the cluster (Phase 6). Learning normal behaviour per workload and a rate
limit on the API are not implemented.
