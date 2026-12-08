// Cluster-test support. The TESTS use your admin login (kubectl) to create and remove their
// own ks-test-* objects; the responder code under test uses only its own kubeconfig.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ResponseFixture } from '@kubeshield/migrate/responses-testdb';
import { ResponderDb } from '../src/db.js';
import { createCluster } from '../src/k8s.js';
import { ResponderLoop } from '../src/loop.js';
import { capturingLogger } from '../src/testing.js';

export const NS = 'payments';
export const IMAGE = 'busybox:1.38.0';
export const KUBECONFIG = path.resolve(process.env.RESPONDER_KUBECONFIG ?? '.kube/kubeshield-responder.kubeconfig');

export function kubectl(args: string[], input?: string): string {
  return execFileSync('kubectl', ['--context', 'kind-kubeshield', ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
}
/** Without the default context, so a test can use another kubeconfig. Never throws. */
export const tryKubectl = (args: string[]) => spawnSync('kubectl', args, { encoding: 'utf8' });

export const podManifest = (name: string, labels: Record<string, string> = { app: name }, namespace = NS) =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace, labels },
    spec: { automountServiceAccountToken: false, terminationGracePeriodSeconds: 1, containers: [{ name: 'main', image: IMAGE, command: ['sleep', '900'] }] },
  });

export function createPod(name: string, labels?: Record<string, string>): string {
  kubectl(['apply', '-f', '-'], podManifest(name, labels));
  kubectl(['-n', NS, 'wait', '--for=condition=Ready', `pod/${name}`, '--timeout=90s']);
  return kubectl(['-n', NS, 'get', 'pod', name, '-o', 'jsonpath={.metadata.uid}']);
}

export const podLabels = (name: string) => JSON.parse(kubectl(['-n', NS, 'get', 'pod', name, '-o', 'jsonpath={.metadata.labels}']) || '{}') as Record<string, string>;
export const policyNames = () => kubectl(['-n', NS, 'get', 'networkpolicy', '-o', 'jsonpath={.items[*].metadata.name}']).split(' ').filter(Boolean).sort();
export const testName = (what: string) => `ks-test-${what}-${randomUUID().slice(0, 6)}`;

/** A responder as in production (real client, responder kubeconfig) on the test database. */
export function realResponder(f: ResponseFixture, o: { execute?: boolean; staleSeconds?: number; crashAfter?: string; crash?: () => never } = {}) {
  const cluster = createCluster(KUBECONFIG);
  const { logger, lines } = capturingLogger();
  const db = new ResponderDb(f.responder, { requestTtlSeconds: 1800, approvedMaxAgeSeconds: 300, staleSeconds: o.staleSeconds ?? 60 });
  const loop = new ResponderLoop({
    db,
    gate: { ready: async () => cluster, report: () => {} },
    namespaces: ['payments', 'batch', 'platform', 'legacy'],
    execute: o.execute ?? true,
    logger,
    crashAfter: o.crashAfter,
    crash: o.crash,
  });
  return { loop, cluster, lines };
}
