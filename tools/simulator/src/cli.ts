// `npm run sim -- --scenario <name> [options]`
import { parseArgs } from 'node:util';
import { createClient } from './client.js';
import { buildPlan, DEFAULT_GAP_MS, DEFAULT_SPREAD_MS } from './plan.js';
import { seedFrom } from './rng.js';
import { execute, sendTimes, summarize } from './run.js';
import type { TargetContainer } from './scenario.js';
import { SCENARIOS, findScenario } from './scenarios/index.js';
import { lookupPod, parseContainerId, TargetError } from './target.js';

const USAGE = `Usage: npm run sim -- --scenario <name> [options]

Scenarios:
${SCENARIOS.map((s) => `  ${s.name.padEnd(22)}${s.description}`).join('\n')}

Options:
  --scenario <name>     required
  --target <url>        ingest API base URL (default http://127.0.0.1:4000)
  --api-key <key>       default: INGEST_API_KEY from .env
  --count <n>           run the scenario n times, each on a new pod (default 1)
  --rate <per-second>   send at a fixed rate; default is each scenario's natural timing
  --seed <value>        reproducible pod names, IPs and pids
  --namespace <name>    Kubernetes namespace in the events (default production)
  --pod <ns>/<name>     aim at a real pod the k8s watcher knows: its namespace, pod name,
                        container, image and 12-character container ID (reads DATABASE_URL).
                        two-pods takes it twice, once per pod
  --container-id <id>   use this 12-hex container ID (overrides the one --pod found)
  --at <ISO time>       time of the first event (default: now). Past times are fine
  --spread <seconds>    gap between consecutive events of the Phase 3 scenarios (default ${DEFAULT_SPREAD_MS / 1000})
  --gap <seconds>       late-bridge: silence between its two bursts (default ${DEFAULT_GAP_MS / 1000})
  --part <bursts|late>  late-bridge: send only the two bursts, or only the late event
  --dry-run             print the events as JSON instead of sending them
  --help`;

function fail(message: string): never {
  console.error(`error: ${message}\n\n${USAGE}`);
  process.exit(2);
}

function positiveNumber(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number, got "${value}"`);
  return n;
}

const { values } = (() => {
  try {
    return parseArgs({
      options: {
        scenario: { type: 'string' },
        target: { type: 'string' },
        'api-key': { type: 'string' },
        count: { type: 'string' },
        rate: { type: 'string' },
        seed: { type: 'string' },
        namespace: { type: 'string' },
        pod: { type: 'string', multiple: true },
        at: { type: 'string' },
        spread: { type: 'string' },
        gap: { type: 'string' },
        part: { type: 'string' },
        'container-id': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    return fail((err as Error).message);
  }
})();

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!values.scenario) fail('--scenario is required');
const scenario = findScenario(values.scenario);
if (!scenario) fail(`unknown scenario "${values.scenario}"`);

const count = positiveNumber('count', values.count) ?? 1;
if (!Number.isInteger(count)) fail('--count must be a whole number');
const rate = positiveNumber('rate', values.rate) ?? scenario.defaultRate;
const seed = seedFrom(values.seed);
const ingestUrl = values.target ?? `http://127.0.0.1:${process.env.INGEST_PORT ?? '4000'}`;
const apiKey = values['api-key'] ?? process.env.INGEST_API_KEY;

let start = new Date();
if (values.at !== undefined) {
  start = new Date(values.at);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(values.at) || Number.isNaN(start.getTime())) fail(`--at must be an ISO time, got "${values.at}"`);
}
const spreadSeconds = positiveNumber('spread', values.spread);
const gapSeconds = positiveNumber('gap', values.gap);
const part = values.part;
if (part !== undefined && part !== 'bursts' && part !== 'late') fail('--part must be bursts or late');
if (part !== undefined && scenario.name !== 'late-bridge') fail('--part applies to late-bridge only');

let target: TargetContainer | undefined;
let targets: TargetContainer[] | undefined;
let namespace = values.namespace ?? 'production';
try {
  const pods = values.pod ?? [];
  if (pods.length > 2 || (pods.length === 2 && scenario.name !== 'two-pods')) fail('--pod may be given twice for two-pods only');
  if (pods.length > 0) {
    const found = [];
    for (const ref of pods) found.push(await lookupPod(process.env.DATABASE_URL, ref));
    if (values.namespace && values.namespace !== found[0]!.namespace) fail('--namespace and --pod disagree; leave out --namespace');
    namespace = found[0]!.namespace;
    target = found[0];
    if (found.length === 2) targets = found;
  }
  if (values['container-id']) target = { ...target, containerId: parseContainerId(values['container-id']) };
} catch (err) {
  if (err instanceof TargetError) {
    console.error(`error: ${err.message}`);
    process.exit(2);
  }
  throw err;
}

const plan = buildPlan(scenario, {
  count, seed, namespace, start, target, targets,
  spreadMs: spreadSeconds === undefined ? undefined : Math.round(spreadSeconds * 1000),
  gapMs: gapSeconds === undefined ? undefined : Math.round(gapSeconds * 1000),
  part: part as 'bursts' | 'late' | undefined,
});
const times = sendTimes(plan, rate);

// ---- dry run: show what would be sent, send nothing ----
if (values['dry-run']) {
  const shown = plan.map((item) => {
    let body: unknown = item.body;
    if (item.body.length > 4000) body = `<${item.body.length} bytes omitted>`;
    else {
      try {
        body = JSON.parse(item.body);
      } catch {
        /* not JSON (that is the point of some malformed payloads): show the raw text */
      }
    }
    return { send_at_ms: Math.round(times[plan.indexOf(item)]!), expect: item.expect, body };
  });
  console.log(JSON.stringify(shown, null, 2));
  console.error(`dry run: ${plan.length} event(s), seed ${seed}, nothing sent`);
  process.exit(0);
}

if (!apiKey) fail('no API key: set INGEST_API_KEY in .env or pass --api-key');

const seconds = ((times.at(-1) ?? 0) / 1000).toFixed(1);
const aim = target
  ? ` at ${(targets ?? [target]).map((t) => `${t.namespace ?? namespace}/${t.pod ?? '(made-up pod)'} container ${t.containerId}`).join(' and ')}`
  : '';
console.log(`scenario ${scenario.name}: ${plan.length} event(s) x ${count} run(s)${aim} -> ${ingestUrl}  (seed ${seed}, ~${seconds}s)`);

const verbose = plan.length <= 50;
const outcomes = await execute(plan, {
  send: createClient(ingestUrl, apiKey),
  rate,
  onOutcome(o, sentAtMs) {
    if (!verbose) return;
    const status = o.result.status ?? `ERR ${o.result.error}`;
    console.log(`  +${(sentAtMs / 1000).toFixed(1)}s  ${String(status).padEnd(4)} ${o.ok ? 'ok  ' : 'FAIL'} ${o.item.label}`);
  },
});

const { byStatus, failed } = summarize(outcomes);
console.log(`responses: ${[...byStatus].map(([s, n]) => `${s} x${n}`).join(', ')}`);
if (failed.length > 0) {
  console.error(`FAILED: ${failed.length} of ${outcomes.length} did not get the expected response`);
  process.exit(1);
}
console.log(`all ${outcomes.length} responses as expected`);
