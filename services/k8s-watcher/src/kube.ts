// The Kubernetes client and informers (section 11). This is the only package
// that imports @kubernetes/client-node.
//
// An informer lists objects once, then holds a watch open so Kubernetes pushes
// every change, and keeps a local cache. In client-node 2.0.2 an informer does
// NOT restart itself after an error (it reports the error and stops), so
// Supervisor restarts it with exponential backoff and logs each attempt.
import { existsSync } from 'node:fs';
import * as k8s from '@kubernetes/client-node';
import type { Logger } from 'pino';
import type { ReplicaSetInfo } from './owner.js';

export type PodInformer = k8s.Informer<k8s.V1Pod> & k8s.ObjectCache<k8s.V1Pod>;
export type ReplicaSetInformer = k8s.Informer<k8s.V1ReplicaSet> & k8s.ObjectCache<k8s.V1ReplicaSet>;

/** Loads the watcher's own restricted kubeconfig. Never the default (admin) one. */
export function loadKubeConfig(file: string): k8s.KubeConfig {
  if (!existsSync(file)) {
    throw new Error(`watcher kubeconfig not found at ${file}. Run: npm run k8s:up (or npm run k8s:watcher-kubeconfig)`);
  }
  const kc = new k8s.KubeConfig();
  kc.loadFromFile(file);
  return kc;
}

export function makePodInformer(kc: k8s.KubeConfig): PodInformer {
  const core = kc.makeApiClient(k8s.CoreV1Api);
  return k8s.makeInformer(kc, '/api/v1/pods', () => core.listPodForAllNamespaces());
}

export function makeReplicaSetInformer(kc: k8s.KubeConfig): ReplicaSetInformer {
  const apps = kc.makeApiClient(k8s.AppsV1Api);
  return k8s.makeInformer(kc, '/apis/apps/v1/replicasets', () => apps.listReplicaSetForAllNamespaces());
}

/** The owner references of a cached ReplicaSet, for the owner resolver. */
export function replicaSetLookup(informer: ReplicaSetInformer) {
  return (namespace: string, name: string): ReplicaSetInfo | undefined => {
    const rs = informer.get(name, namespace);
    if (!rs) return undefined;
    return { owners: (rs.metadata?.ownerReferences ?? []).map((o) => ({ kind: o.kind, name: o.name, controller: o.controller === true })) };
  };
}

/** HTTP status of an API error, if it has one (ApiException.code, or statusCode). */
export function errorStatus(err: unknown): number | undefined {
  const e = err as { code?: unknown; statusCode?: unknown } | null;
  const status = typeof e?.code === 'number' ? e.code : e?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] ?? err.message;
  return String(err);
}

export interface Startable {
  start(): Promise<void>;
  stop(): Promise<void>;
  on(verb: 'error', cb: (err?: unknown) => void): void;
}

/** Keeps one informer running: restarts it after any error, waiting 500 ms doubling up to 30 s. */
export class Supervisor {
  #attempt = 0;
  #failedThisCycle = false;
  #stopped = false;
  #timer: NodeJS.Timeout | null = null;
  #resolveSynced!: () => void;
  /** Resolves after the first complete list, which is when reconcile can run. */
  readonly synced = new Promise<void>((r) => (this.#resolveSynced = r));

  constructor(
    readonly name: string,
    private readonly informer: Startable,
    private readonly logger: Logger,
    private readonly backoff = { minMs: 500, maxMs: 30_000 },
  ) {
    informer.on('error', (err) => this.#onError(err));
  }

  get attempts(): number {
    return this.#attempt;
  }

  async start(): Promise<void> {
    if (this.#stopped) return;
    this.#failedThisCycle = false;
    await this.informer.start();
    if (this.#failedThisCycle || this.#stopped) return;
    if (this.#attempt > 0) this.logger.info({ informer: this.name, after_attempts: this.#attempt }, 'kubernetes API reachable again');
    this.#attempt = 0;
    this.#resolveSynced();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    await this.informer.stop();
  }

  #onError(err: unknown): void {
    if (this.#stopped) return;
    this.#failedThisCycle = true;
    this.#attempt += 1;
    const delay = Math.min(this.backoff.minMs * 2 ** (this.#attempt - 1), this.backoff.maxMs);
    const status = errorStatus(err);
    if (status === 401 || status === 403) {
      this.logger.error(
        { informer: this.name, status, attempt: this.#attempt, retry_in_ms: delay },
        'the Kubernetes API refused the watcher token; it has probably expired (8 hours). Run: npm run k8s:watcher-kubeconfig',
      );
    } else {
      this.logger.warn(
        { informer: this.name, status, attempt: this.#attempt, retry_in_ms: delay, err: errorMessage(err) },
        'kubernetes API error; will reconnect',
      );
    }
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.start();
    }, delay);
  }
}
