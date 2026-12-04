// Explanations: fixed templates filled with an incident's facts. No AI model, no
// randomness, no clock: the same facts always give the same words.
//
// Wording rules:
// 1. Observations are facts; interpretations are hedged ("consistent with", "possible").
//    Nothing says "the attacker" as if it were proven.
// 2. Nothing claims more than the evidence: `limits` is always present.
// 3. Fixed formats: UTC HH:MM:SS, dates YYYY-MM-DD, durations like "4 min 29 s".
// 4. Text is built by concatenation of sanitised values. No template engine ever runs
//    over untrusted text, so "{{x}}" or "${x}" in a command line comes out literally.
import { FIELD_MAX, sanitize, SUMMARY_MAX, cap } from './sanitize.js';
import { compareDetections, type CorrDetection } from './types.js';
import { orderStages, stagesByFirstAppearance, type Band, type RiskResult } from './score.js';

export interface ExplainInput {
  namespace: string | null;
  podName: string | null;
  workloadKind: string | null;
  workloadName: string | null;
  /** The incident's linked detections. */
  detections: readonly Pick<CorrDetection, 'detectionId' | 'eventTimeMs' | 'ruleId' | 'stage' | 'score' | 'reason'>[];
  ruleNames: ReadonlyMap<string, string>;
  risk: RiskResult;
  stageOrder: readonly string[];
  /** The incident's first and last event time (the whole session). */
  firstMs: number;
  lastMs: number;
  droppedCount: number;
  maxDetections: number;
  treeTruncated: boolean;
  treeMaxNodes: number;
  eventsWithoutProcess: number;
  /** Set when this incident follows an earlier one on the same pod: the silence between them. */
  previousGapMs: number | null;
}

export interface TimelineEntry {
  date: string; // YYYY-MM-DD (UTC)
  time: string; // HH:MM:SS (UTC)
  stage: string;
  rule_id: string;
  rule_name: string;
  fact: string;
  count: number; // consecutive repeats of the same rule collapse into one entry
}

export interface Explanation {
  title: string;
  headline: string;
  summary: string;
  timeline: TimelineEntry[];
  why_it_matters: string[];
  what_to_check: string[];
  limits: string[];
}

// ---- fixed formats ----

const two = (n: number) => String(n).padStart(2, '0');
export function utcDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
}
export function utcTime(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}
/** "0 s", "45 s", "4 min 29 s", "2 h 5 min", "3 d 4 h". Whole seconds, rounded down. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const stageLabel = (stage: string) => sanitize(stage, 60).replace(/_/g, ' ');

/** "a", "a and b", "a, b and c" */
function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

// ---- tables (each row has a test) ----

/** First match wins. `all` lists stages that must all be present. */
export const HEADLINES: readonly { all: readonly string[]; text: string }[] = [
  { all: ['credential_access', 'command_and_control'], text: 'possible credential theft with outbound command-and-control traffic' },
  { all: ['persistence', 'defense_evasion'], text: 'possible persistence with tampered system files' },
  { all: ['execution', 'discovery'], text: 'interactive shell with reconnaissance' },
  { all: ['privilege_escalation'], text: 'possible privilege escalation' },
  { all: ['credential_access'], text: 'possible credential access' },
  { all: ['command_and_control'], text: 'suspicious outbound network activity' },
  { all: ['persistence'], text: 'possible persistence' },
  { all: ['defense_evasion'], text: 'possible tampering with system binaries' },
  { all: ['discovery'], text: 'reconnaissance of the cluster' },
  { all: ['execution'], text: 'unexpected program execution' },
];

export function headline(stages: readonly string[], detectionCount: number): string {
  const set = new Set(stages);
  const hit = HEADLINES.find((h) => h.all.every((s) => set.has(s)));
  return hit ? hit.text : `suspicious activity (${plural(detectionCount, 'detection')})`;
}

export const WHY_IT_MATTERS: Readonly<Record<string, string>> = {
  execution: 'Execution: an unexpected program or shell ran inside the container. Production containers rarely need one, so it often means someone is working inside it.',
  persistence: 'Persistence: scheduled jobs or system configuration were changed. Changes like these can let activity survive a restart or come back later.',
  privilege_escalation: 'Privilege escalation: a privileged or sensitive-mount container started. Such a container can reach the node it runs on.',
  defense_evasion: 'Defense evasion: a system binary was modified. A replaced binary can hide activity from people and tools that rely on it.',
  credential_access: 'Credential access: a credential file or the Kubernetes API token was read. Stolen credentials let activity spread beyond this pod.',
  discovery: 'Discovery: the container asked the Kubernetes API about the cluster. Mapping the cluster usually comes before moving to other workloads.',
  command_and_control: 'Command and control: the container ran network tools or connected to public addresses or backdoor ports. This is how tools are fetched and data is sent out.',
};

export const WHAT_TO_CHECK: Readonly<Record<string, readonly string[]>> = {
  execution: ['Review the pod\'s recent logs and who is allowed to open a shell in it.', 'Compare the processes in the tree with what the image is expected to run.'],
  persistence: ['Compare cron and /etc files in the container with the image.'],
  privilege_escalation: ['Check why the workload runs privileged or with host mounts, and whether it needs to.'],
  defense_evasion: ['Compare the modified binary with the one in the image (size, checksum).'],
  credential_access: ['Find out which credentials or tokens the pod can read and what they grant.', 'Review the service account\'s permissions and recent API activity.'],
  discovery: ['Review the Kubernetes audit log for requests from this pod\'s service account.'],
  command_and_control: ['Look up the remote addresses in the timeline and check other pods for connections to them.'],
};

const GENERIC_CHECKS = ['Check whether this activity matches a known deployment, debugging session or maintenance task.'];

// ---- the explanation ----

function factorPhrase(f: RiskResult['factors'][number]): string {
  switch (f.key) {
    case 'base':
      return `highest detection ${f.points}`;
    case 'stage_spread':
      return `${plural(Number(f.detail.extra_stages), 'further stage')} (+${f.points})`;
    case 'progression':
      return `forward progression (+${f.points})`;
    case 'repeat':
      return `repeated rules (+${f.points})`;
    case 'posture':
      return `${plural((f.detail.checks as unknown[]).length, 'configuration finding')} (+${f.points})`;
    case 'clamp':
      return `capped at 100 (${f.points})`;
  }
}

export function explainIncident(input: ExplainInput): Explanation {
  const ns = sanitize(input.namespace ?? 'unknown namespace', 63);
  const pod = sanitize(input.podName ?? 'unknown pod', 120);
  const owner = input.workloadKind && input.workloadName ? `${sanitize(input.workloadKind, 40)} ${sanitize(input.workloadName, 120)}` : null;
  const detections = [...input.detections].sort(compareDetections);
  const n = detections.length;
  const byOrder = orderStages(detections.map((d) => d.stage), input.stageOrder);
  const firstSeen = stagesByFirstAppearance(detections);
  const head = headline(byOrder, n);
  const band = input.risk.band as Band;
  const title = cap(`${capitalise(band)} incident on ${ns}/${pod}: ${head}`, FIELD_MAX);

  // Summary: what ran where and when; how many detections and stages; the score and its top two factors.
  const sameDay = utcDate(input.firstMs) === utcDate(input.lastMs);
  const when = sameDay
    ? `between ${utcTime(input.firstMs)} and ${utcTime(input.lastMs)} UTC on ${utcDate(input.firstMs)}`
    : `between ${utcDate(input.firstMs)} ${utcTime(input.firstMs)} and ${utcDate(input.lastMs)} ${utcTime(input.lastMs)} UTC`;
  const sentences: string[] = [];
  sentences.push(
    `Pod ${ns}/${pod}${owner ? ` (${owner})` : ''} produced ${plural(n, 'detection')} across ${plural(byOrder.length, 'attack stage')} ` +
      `${when} (${duration(input.lastMs - input.firstMs)}).`,
  );
  const progression = input.risk.factors.some((f) => f.key === 'progression');
  const labels = firstSeen.map(stageLabel);
  if (labels.length === 1) {
    sentences.push(`All detections were in the ${labels[0]} stage.`);
  } else if (progression) {
    const middle = labels.slice(1, -1);
    sentences.push(
      `Activity moved from ${labels[0]}${middle.length ? ` through ${list(middle)}` : ''} to ${labels.at(-1)}, which is consistent with an attack in progress.`,
    );
  } else {
    sentences.push(`Stages seen, in order of first appearance: ${list(labels)}.`);
  }
  const top = input.risk.factors
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.key !== 'clamp')
    .sort((a, b) => b.f.points - a.f.points || a.i - b.i)
    .slice(0, 2)
    .sort((a, b) => a.i - b.i)
    .map(({ f }) => factorPhrase(f));
  sentences.push(`Risk score ${input.risk.score} (${band}): ${list(top)}.`);
  if (input.previousGapMs !== null) {
    sentences.push(`It follows an earlier incident on the same pod that ended ${duration(input.previousGapMs)} before it began.`);
  }
  const summary = cap(sentences.join(' '), SUMMARY_MAX);

  // Timeline: one entry per detection in time order; consecutive repeats of a rule collapse.
  const timeline: TimelineEntry[] = [];
  for (const d of detections) {
    const last = timeline.at(-1);
    if (last && last.rule_id === sanitize(d.ruleId, 40)) {
      last.count++;
      continue;
    }
    timeline.push({
      date: utcDate(d.eventTimeMs),
      time: utcTime(d.eventTimeMs),
      stage: stageLabel(d.stage),
      rule_id: sanitize(d.ruleId, 40),
      rule_name: sanitize(input.ruleNames.get(d.ruleId) ?? d.ruleId, 120),
      fact: sanitize(d.reason, FIELD_MAX),
      count: 1,
    });
  }

  const why = byOrder.map((s) => WHY_IT_MATTERS[s] ?? `${capitalise(stageLabel(s))}: detections in this stage were reported.`);
  const checks = [...new Set([...byOrder.flatMap((s) => WHAT_TO_CHECK[s] ?? []), ...GENERIC_CHECKS])];

  const limits = [
    'The process tree shows only the processes behind this incident\'s detections, not everything that ran in the container.',
    'Stages and scores come from matching rules: they describe what was observed, not who did it or why.',
  ];
  if (input.treeTruncated) limits.push(`The process tree was cut at ${input.treeMaxNodes} processes; later ones are not shown.`);
  if (input.droppedCount > 0) {
    limits.push(`${plural(input.droppedCount, 'further detection was', 'further detections were')} not linked because the incident reached its cap of ${input.maxDetections}.`);
  }
  if (input.eventsWithoutProcess > 0) {
    limits.push(`${plural(input.eventsWithoutProcess, 'event', 'events')} carried no process id and ${input.eventsWithoutProcess === 1 ? 'is' : 'are'} missing from the tree.`);
  }
  if (!owner) limits.push('The workload that owns the pod was not known when the events were stored.');

  return { title, headline: head, summary, timeline, why_it_matters: why, what_to_check: checks, limits };
}
