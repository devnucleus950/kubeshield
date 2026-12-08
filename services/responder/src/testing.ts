// Test support: an in-memory cluster that behaves like the API server in the ways the
// responder depends on (404, 409, 422 on a failed "test" op, dryRun storing nothing), and
// a logger that keeps its lines.
import { randomUUID } from 'node:crypto';
import { pino, type Logger } from 'pino';
import { ClusterError, type Cluster, type JsonPatchOp, type NetworkPolicyObject, type PodInfo, type PolicyInfo } from './cluster.js';
import { permissionTable, type PermissionCheck } from './permissions.js';

const NAMESPACES = ['payments', 'batch', 'platform', 'legacy'];
const key = (c: PermissionCheck) => `${c.verb}|${c.group}|${c.resource}|${c.subresource ?? ''}|${c.namespace ?? ''}`;

export interface Failure {
  /** e.g. "patchPod" or "createPolicy" */
  method: string;
  status: number | null;
  message?: string;
  /** How many times to fail (default: always). */
  times?: number;
  /** Only real calls (true) or only dry runs (false); default both. */
  real?: boolean;
  /** Apply the change, then fail: the answer was lost on the way back. */
  applied?: boolean;
}

export class FakeCluster implements Cluster {
  pods = new Map<string, PodInfo>();
  policies = new Map<string, PolicyInfo>();
  /** Every call: "createPolicy payments/ks-isolate-x" (with " dry" for dry runs). */
  log: string[] = [];
  failures: Failure[] = [];
  /** Rows that answer differently from the responder's table. */
  wrong = new Set<string>();

  addPod(namespace: string, name: string, o: Partial<PodInfo> = {}): PodInfo {
    const pod: PodInfo = { uid: randomUUID(), phase: 'Running', hostNetwork: false, labels: { app: name }, ...o };
    this.pods.set(`${namespace}/${name}`, pod);
    return pod;
  }

  addPolicy(namespace: string, name: string, o: Partial<PolicyInfo> = {}): void {
    this.policies.set(`${namespace}/${name}`, { name, labels: {}, podSelector: {}, policyTypes: ['Ingress'], ingressRules: 0, egressRules: 0, ...o });
  }

  /** Changes that were really applied (never dry runs or reads). */
  writes(): string[] {
    return this.log.filter((l) => /^(patchPod|createPolicy|deletePolicy) /.test(l) && !l.endsWith(' dry'));
  }

  private enter(method: string, target: string, dryRun?: boolean): Failure | undefined {
    this.log.push(`${method} ${target}${dryRun ? ' dry' : ''}`);
    const f = this.failures.find((x) => x.method === method && (x.times === undefined || x.times > 0) && (x.real === undefined || x.real === !dryRun));
    if (!f) return undefined;
    if (f.times !== undefined) f.times--;
    if (!f.applied) throw new ClusterError(f.status, f.message ?? 'forced failure');
    return f;
  }

  private lost(f: Failure | undefined): void {
    if (f) throw new ClusterError(f.status, f.message ?? 'answer lost');
  }

  async canI(c: PermissionCheck): Promise<boolean> {
    this.enter('canI', key(c));
    const expected = permissionTable(NAMESPACES).find((r) => key(r) === key(c))?.allowed ?? false;
    return this.wrong.has(key(c)) || this.wrong.has('*') ? !expected : expected;
  }

  async getPod(namespace: string, name: string): Promise<PodInfo | null> {
    this.enter('getPod', `${namespace}/${name}`);
    const pod = this.pods.get(`${namespace}/${name}`);
    return pod ? structuredClone(pod) : null;
  }

  async patchPod(namespace: string, name: string, ops: JsonPatchOp[], o: { dryRun: boolean }): Promise<void> {
    const lost = this.enter('patchPod', `${namespace}/${name}`, o.dryRun);
    const pod = this.pods.get(`${namespace}/${name}`);
    if (!pod) throw new ClusterError(404, `pods "${name}" not found`);
    const next = structuredClone(pod);
    const unescape = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
    for (const op of ops) {
      const invalid = () => new ClusterError(422, 'the server rejected our request due to an error in our request');
      if (op.path === '/metadata/uid') {
        if (op.op !== 'test' || next.uid !== op.value) throw invalid();
        continue;
      }
      if (op.path === '/metadata/labels') {
        if (op.op !== 'add') throw invalid();
        next.labels = {};
        continue;
      }
      const m = /^\/metadata\/labels\/([^/]+)$/.exec(op.path);
      if (!m || !next.labels) throw invalid();
      const label = unescape(m[1]!);
      if (op.op === 'add') next.labels[label] = String(op.value);
      else if (!(label in next.labels) || (op.op === 'test' && next.labels[label] !== op.value)) throw invalid();
      else if (op.op === 'remove') delete next.labels[label];
    }
    if (!o.dryRun) this.pods.set(`${namespace}/${name}`, next);
    this.lost(lost);
  }

  async listPolicies(namespace: string): Promise<PolicyInfo[]> {
    this.enter('listPolicies', namespace);
    return [...this.policies.entries()].filter(([k]) => k.startsWith(`${namespace}/`)).map(([, v]) => structuredClone(v));
  }

  async getPolicy(namespace: string, name: string): Promise<PolicyInfo | null> {
    this.enter('getPolicy', `${namespace}/${name}`);
    const p = this.policies.get(`${namespace}/${name}`);
    return p ? structuredClone(p) : null;
  }

  async createPolicy(namespace: string, policy: NetworkPolicyObject, o: { dryRun: boolean }): Promise<void> {
    const name = policy.metadata.name;
    const lost = this.enter('createPolicy', `${namespace}/${name}`, o.dryRun);
    if (this.policies.has(`${namespace}/${name}`)) throw new ClusterError(409, `networkpolicies "${name}" already exists`);
    if (!o.dryRun) {
      this.policies.set(`${namespace}/${name}`, {
        name,
        labels: { ...policy.metadata.labels },
        podSelector: structuredClone(policy.spec.podSelector),
        policyTypes: [...policy.spec.policyTypes],
        ingressRules: 0,
        egressRules: 0,
      });
    }
    this.lost(lost);
  }

  async deletePolicy(namespace: string, name: string, o: { dryRun: boolean }): Promise<void> {
    const lost = this.enter('deletePolicy', `${namespace}/${name}`, o.dryRun);
    if (!this.policies.has(`${namespace}/${name}`)) throw new ClusterError(404, `networkpolicies "${name}" not found`);
    if (!o.dryRun) this.policies.delete(`${namespace}/${name}`);
    this.lost(lost);
  }
}

export function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (s: string) => void lines.push(s) });
  return { logger, lines };
}
