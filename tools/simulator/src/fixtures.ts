// Runs each Phase 3 scenario through the REAL rule engine (packages/detection)
// and the real normalizer, with no database, and turns the result into the
// fixtures packages/correlation is tested with. `npm run fixtures:gen` writes
// them; a test fails if regenerating would change a file.
//
// Everything is fixed: start time, seed, pod identities, event and detection ids.
// Enrichment is what the worker would copy onto the event for these pods.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { compileRuleSet, evaluate, type RuleSet } from '@kubeshield/detection';
import { extractProcess, PROCESS_OUTPUT_FIELDS } from '@kubeshield/correlation';
import { falcoEventSchema, normalize } from '@kubeshield/shared';
import { buildPlan } from './plan.js';
import type { TargetContainer } from './scenario.js';
import { findScenario } from './scenarios/index.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const FIXTURES_DIR = `${ROOT}packages/correlation/fixtures`;

export const FIXTURE_START = '2026-01-15T14:02:11.000Z';
const FIXTURE_SEED = 7;
const PROTECTED = new Set(['payments', 'platform']); // the .env.example default

interface FixturePod extends TargetContainer {
  pod_uid: string;
  namespace: string;
  pod: string;
  containerId: string;
  workload_kind: string;
  workload_name: string;
  privileged: boolean;
}

// Shaped like the demo cluster: a protected app, a privileged batch job, an unprotected cache.
export const FIXTURE_PODS: Record<'a' | 'b' | 'c', FixturePod> = {
  a: {
    pod_uid: '0a0a0a0a-0000-4000-8000-00000000000a', namespace: 'payments', pod: 'payments-7d9f-xk2lp',
    containerId: 'aaaaaaaaaaaa', containerName: 'payments', image: 'acme/payments', hostname: 'kubeshield-worker',
    workload_kind: 'Deployment', workload_name: 'payments', privileged: false,
  },
  b: {
    pod_uid: '0b0b0b0b-0000-4000-8000-00000000000b', namespace: 'batch', pod: 'legacy-batch-66d9-d86vl',
    containerId: 'bbbbbbbbbbbb', containerName: 'legacy-batch', image: 'busybox', hostname: 'kubeshield-worker',
    workload_kind: 'Deployment', workload_name: 'legacy-batch', privileged: true,
  },
  c: {
    pod_uid: '0c0c0c0c-0000-4000-8000-00000000000c', namespace: 'legacy', pod: 'old-cache-55d4-4s4gv',
    containerId: 'cccccccccccc', containerName: 'old-cache', image: 'busybox', hostname: 'kubeshield-worker',
    workload_kind: 'Deployment', workload_name: 'old-cache', privileged: false,
  },
};

export const FIXTURE_SCENARIOS: { name: string; pods: ('a' | 'b' | 'c')[] }[] = [
  { name: 'kill-chain', pods: ['a'] },
  { name: 'benign-noise', pods: ['c'] },
  { name: 'two-pods', pods: ['a', 'b'] },
  { name: 'pid-reuse', pods: ['a'] },
  { name: 'late-bridge', pods: ['a'] },
];

export interface FixtureEvent {
  event_id: string;
  event_time: string;
  part?: 'bursts' | 'late';
  pod_uid: string;
  container_id: string;
  process: ReturnType<typeof extractProcess>;
}

export interface FixtureDetection {
  detection_id: string;
  event_id: string;
  event_time: string;
  pod_uid: string;
  rule_id: string;
  rule_name: string;
  category: string;
  stage: string;
  score: number;
  suppressed: boolean;
  reason: string;
}

export interface Fixture {
  scenario: string;
  generated_by: string;
  start: string;
  pods: { pod_uid: string; namespace: string; pod_name: string; workload_kind: string; workload_name: string; privileged: boolean; container_id: string }[];
  events: FixtureEvent[];
  detections: FixtureDetection[];
}

const pad = (n: number) => String(n).padStart(12, '0');

export async function loadRules(): Promise<RuleSet> {
  const [rules, suppressions] = await Promise.all([
    readFile(`${ROOT}rules/detections.yaml`, 'utf8'),
    readFile(`${ROOT}rules/suppressions.yaml`, 'utf8'),
  ]);
  const result = compileRuleSet({
    rules: { name: 'rules/detections.yaml', text: rules },
    suppressions: { name: 'rules/suppressions.yaml', text: suppressions },
    now: new Date(FIXTURE_START),
  });
  if (!result.ok) throw new Error(`rules did not load: ${JSON.stringify(result.issues)}`);
  return result.ruleSet;
}

export function generateFixture(ruleSet: RuleSet, name: string, podKeys: ('a' | 'b' | 'c')[], index: number): Fixture {
  const scenario = findScenario(name);
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  const pods = podKeys.map((k) => FIXTURE_PODS[k]);
  const byContainer = new Map(pods.map((p) => [p.containerId, p]));
  const start = new Date(FIXTURE_START);
  const plan = buildPlan(scenario, {
    count: 1, seed: FIXTURE_SEED, namespace: pods[0]!.namespace, start,
    target: pods[0], targets: pods.length > 1 ? pods : undefined,
  });

  const events: FixtureEvent[] = [];
  const detections: FixtureDetection[] = [];
  const names = new Map(ruleSet.rules.map((r) => [r.id, r.name]));
  plan.forEach((item, i) => {
    const raw = falcoEventSchema.parse(JSON.parse(item.body));
    const eventId = `e${index}000000-0000-4000-8000-${pad(i)}`;
    const n = normalize(raw, eventId, FIXTURE_START);
    const pod = byContainer.get(n.container_id ?? '');
    if (!pod) throw new Error(`${name}: event ${i} has an unknown container ${n.container_id}`);
    const enrichment = {
      origin: 'runtime' as const, pod_uid: pod.pod_uid, workload_kind: pod.workload_kind, workload_name: pod.workload_name,
      workload_privileged: pod.privileged, enrichment_status: 'enriched' as const,
    };
    const subset = Object.fromEntries(PROCESS_OUTPUT_FIELDS.map((k) => [k, raw.output_fields[k]]));
    events.push({
      event_id: eventId,
      event_time: n.occurred_at,
      ...(item.part ? { part: item.part } : {}),
      pod_uid: pod.pod_uid,
      container_id: pod.containerId,
      process: extractProcess(n, subset),
    });
    for (const d of evaluate(ruleSet, { ...n, ...enrichment }, { now: start, protectedNamespaces: PROTECTED })) {
      detections.push({
        detection_id: `d${index}000000-0000-4000-8000-${pad(detections.length)}`,
        event_id: eventId,
        event_time: n.occurred_at,
        pod_uid: pod.pod_uid,
        rule_id: d.rule_id,
        rule_name: names.get(d.rule_id) ?? d.rule_id,
        category: d.category,
        stage: d.stage,
        score: d.score_final,
        suppressed: d.suppressed,
        reason: d.reason,
      });
    }
  });

  return {
    scenario: name,
    generated_by: 'npm run fixtures:gen (tools/simulator/src/fixtures.ts): real rules, no database',
    start: FIXTURE_START,
    pods: pods.map((p) => ({
      pod_uid: p.pod_uid, namespace: p.namespace, pod_name: p.pod, workload_kind: p.workload_kind,
      workload_name: p.workload_name, privileged: p.privileged, container_id: p.containerId,
    })),
    events,
    detections,
  };
}

export async function generateAll(): Promise<Map<string, string>> {
  const ruleSet = await loadRules();
  const out = new Map<string, string>();
  FIXTURE_SCENARIOS.forEach(({ name, pods }, i) => {
    out.set(`${name}.json`, JSON.stringify(generateFixture(ruleSet, name, pods, i + 1), null, 2) + '\n');
  });
  return out;
}
