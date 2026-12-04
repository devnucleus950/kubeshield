// Builds realistic Falco-style events. Scenarios describe WHAT happens; this
// file knows how Falco formats it.
import { FIELDS, type RuleDef } from './rules.js';
import type { Rng } from './rng.js';
import type { ScenarioContext, SimItem, TargetContainer } from './scenario.js';

const APPS = ['payments', 'checkout', 'inventory', 'auth', 'search', 'orders'] as const;
const IMAGES: Record<(typeof APPS)[number], string> = {
  payments: 'acme/payments',
  checkout: 'acme/checkout',
  inventory: 'acme/inventory',
  auth: 'acme/auth',
  search: 'acme/search',
  orders: 'acme/orders',
};
const NODES = ['kubeshield-worker', 'kubeshield-worker2'] as const;

// Documentation-only address ranges (RFC 5737): they look like public IPs but
// can never belong to a real host, so the simulator cannot touch anyone.
const PUBLIC_RANGES = ['203.0.113', '198.51.100', '192.0.2'] as const;

export interface Container {
  pod: string;
  containerId: string;
  containerName: string;
  image: string;
  hostname: string;
  podIp: string;
  /** Set when the target names its own namespace (two-pods with --pod); otherwise ctx.namespace. */
  namespace?: string;
}

// A fresh pod, like "payments-7d9f-xk2lp". Each scenario run gets its own,
// unless --pod / --container-id gave a real one to aim at (`target`).
export function makeContainer(rng: Rng, target?: TargetContainer): Container {
  const app = rng.pick(APPS);
  const made: Container = {
    pod: `${app}-${rng.alnum(4)}-${rng.alnum(5)}`,
    containerId: rng.hex(12),
    containerName: app,
    image: IMAGES[app],
    hostname: rng.pick(NODES),
    podIp: `10.244.${rng.int(0, 3)}.${rng.int(2, 250)}`,
  };
  const real = Object.fromEntries(Object.entries(target ?? {}).filter(([, v]) => v !== undefined));
  return { ...made, ...real };
}

export function publicIp(rng: Rng): string {
  return `${rng.pick(PUBLIC_RANGES)}.${rng.int(2, 250)}`;
}

export interface Proc {
  name: string;
  cmdline: string;
  pid: number;
  ppid: number;
  pname: string;
  user?: string;
  /** Container-namespace pid and parent pid (proc.vpid, proc.pvpid) and the executable path. Phase 3 scenarios set them. */
  vpid?: number;
  pvpid?: number;
  exepath?: string;
}

export interface EventSpec {
  rule: RuleDef;
  container: Container;
  proc: Proc;
  offsetMs: number;
  extraFields?: Record<string, unknown>;
  tags?: string[]; // replaces the rule's default tags when given
}

// Falco stamps events with nanoseconds ("...07.123456789Z"); mimic that.
function falcoTimestamp(start: Date, offsetMs: number, rng: Rng): string {
  const iso = new Date(start.getTime() + offsetMs).toISOString(); // ends in ".123Z"
  return iso.slice(0, -1) + String(rng.int(0, 999_999)).padStart(6, '0') + 'Z';
}

export function falcoEvent(ctx: ScenarioContext, spec: EventSpec): Record<string, unknown> {
  const { rule, container: c, proc, extraFields } = spec;
  const user = proc.user ?? 'root';
  const namespace = c.namespace ?? ctx.namespace;
  const output =
    `${rule.message} (user=${user} process=${proc.name} cmdline=${proc.cmdline} ` +
    `pid=${proc.pid} pod=${c.pod} ns=${namespace} container_id=${c.containerId} image=${c.image})`;
  const lineage: Record<string, unknown> = {};
  if (proc.vpid !== undefined) lineage[FIELDS.procVpid] = proc.vpid;
  if (proc.pvpid !== undefined) lineage[FIELDS.procPvpid] = proc.pvpid;
  if (proc.exepath !== undefined) lineage[FIELDS.procExepath] = proc.exepath;
  return {
    time: falcoTimestamp(ctx.start, spec.offsetMs, ctx.rng),
    rule: rule.rule,
    priority: rule.priority,
    output,
    hostname: c.hostname,
    tags: spec.tags ?? rule.tags,
    output_fields: {
      [FIELDS.namespace]: namespace,
      [FIELDS.pod]: c.pod,
      [FIELDS.containerId]: c.containerId,
      [FIELDS.containerName]: c.containerName,
      [FIELDS.image]: c.image,
      [FIELDS.procName]: proc.name,
      [FIELDS.procCmdline]: proc.cmdline,
      [FIELDS.procPid]: proc.pid,
      [FIELDS.procPpid]: proc.ppid,
      [FIELDS.procPname]: proc.pname,
      [FIELDS.user]: user,
      ...lineage,
      ...extraFields,
    },
  };
}

export function accepted(offsetMs: number, event: Record<string, unknown>): SimItem {
  return { offsetMs, body: JSON.stringify(event), expect: 'accepted', label: String(event.rule) };
}
