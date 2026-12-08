// Before the responder does anything with the cluster, it asks the API server what its own
// identity may do. Too much power (an admin kubeconfig) or too little: refuse to run.
// The ClusterGate repeats the check whenever the kubeconfig file changes.
import { statSync } from 'node:fs';
import type { Logger } from 'pino';
import { ClusterError, type Cluster } from './cluster.js';
import { describeCheck, permissionTable, type PermissionCheck } from './permissions.js';

export interface CheckRow {
  check: PermissionCheck;
  actual: boolean;
}

export async function runSelfCheck(cluster: Cluster, namespaces: readonly string[]): Promise<{ ok: boolean; rows: CheckRow[] }> {
  const rows: CheckRow[] = [];
  for (const check of permissionTable(namespaces)) rows.push({ check, actual: await cluster.canI(check) });
  return { ok: rows.every((r) => r.actual === r.check.allowed), rows };
}

export function formatTable(rows: readonly CheckRow[]): string {
  const yn = (b: boolean) => (b ? 'yes' : 'no ');
  return rows
    .map((r) => `${r.actual === r.check.allowed ? '      ' : 'WRONG '} must be ${yn(r.check.allowed)} is ${yn(r.actual)}  ${describeCheck(r.check)}`)
    .join('\n');
}

export const TOKEN_EXPIRED = 'cluster token expired: run npm run k8s:responder-creds';

export interface GateOptions {
  kubeconfigFile: string;
  namespaces: readonly string[];
  connect: (file: string) => Cluster;
  logger: Logger;
  /** The identity has the wrong rights. The responder prints the table and exits. */
  onWrongIdentity: (table: string) => void;
}

export class ClusterGate {
  private verified: { cluster: Cluster; stamp: number } | null = null;
  private lastProblem = '';

  constructor(private readonly o: GateOptions) {}

  /** The cluster client, only if its identity has passed the check; otherwise null. */
  async ready(): Promise<Cluster | null> {
    let stamp: number;
    try {
      stamp = statSync(this.o.kubeconfigFile).mtimeMs;
    } catch {
      this.say('responder kubeconfig not found: run npm run k8s:responder-creds');
      return null;
    }
    if (this.verified?.stamp === stamp) return this.verified.cluster;
    this.verified = null;
    try {
      const cluster = this.o.connect(this.o.kubeconfigFile);
      const result = await runSelfCheck(cluster, this.o.namespaces);
      if (!result.ok) {
        this.o.onWrongIdentity(formatTable(result.rows));
        return null;
      }
      this.verified = { cluster, stamp };
      this.lastProblem = '';
      this.o.logger.info({ checks: result.rows.length }, 'cluster identity verified: it has exactly the expected rights');
      return cluster;
    } catch (err) {
      this.report(err);
      return null;
    }
  }

  /** After a failed call: an expired token means checking again from scratch. */
  report(err: unknown): void {
    if (err instanceof ClusterError && err.status === 401) {
      this.verified = null;
      this.say(TOKEN_EXPIRED);
    } else {
      this.say(`cannot use the cluster: ${err instanceof ClusterError ? err.message : 'unreadable kubeconfig'}`);
    }
  }

  /** Each distinct problem once, and again every 30th time, so the log is not flooded. */
  private repeats = 0;
  private say(message: string): void {
    this.repeats = message === this.lastProblem ? this.repeats + 1 : 0;
    this.lastProblem = message;
    if (this.repeats % 30 === 0) this.o.logger.error(message);
  }
}
