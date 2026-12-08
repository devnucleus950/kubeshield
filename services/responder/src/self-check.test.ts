// The startup self-check and the gate: only an identity with exactly the expected rights is
// used, an expired token is waited out, and nothing secret is logged (rule 12).
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ClusterError } from './cluster.js';
import { crashHook } from './crash-hook.js';
import { createCluster, toClusterError } from './k8s.js';
import { permissionTable } from './permissions.js';
import { ClusterGate, formatTable, runSelfCheck, TOKEN_EXPIRED } from './self-check.js';
import { capturingLogger, FakeCluster } from './testing.js';

const NS = ['payments', 'batch', 'platform', 'legacy'];
const dir = mkdtempSync(path.join(tmpdir(), 'ks-responder-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('permission table', () => {
  it('has the brief\'s rows for every namespace, and the cluster-wide refusals', () => {
    const rows = permissionTable(NS);
    expect(rows).toHaveLength(NS.length * 10 + 4);
    expect(rows.filter((r) => r.allowed).every((r) => NS.includes(r.namespace!))).toBe(true);
  });
});

describe('self-check', () => {
  it('passes only when every answer matches', async () => {
    expect((await runSelfCheck(new FakeCluster(), NS)).ok).toBe(true);
  });

  it('an admin identity fails and the table marks the wrong rows', async () => {
    const admin = new FakeCluster();
    admin.canI = async () => true;
    const r = await runSelfCheck(admin, NS);
    expect(r.ok).toBe(false);
    expect(formatTable(r.rows)).toContain('WRONG  must be no  is yes  delete pods in payments');
    expect(formatTable(r.rows)).toContain('       must be yes is yes  get pods in payments');
  });

  it('too little power fails too', async () => {
    const weak = new FakeCluster();
    weak.canI = async () => false;
    expect((await runSelfCheck(weak, NS)).ok).toBe(false);
  });
});

describe('the gate', () => {
  const file = path.join(dir, 'kubeconfig');
  writeFileSync(file, 'x');

  it('checks once, and again when the kubeconfig file changes', async () => {
    const fake = new FakeCluster();
    let connects = 0;
    const gate = new ClusterGate({ kubeconfigFile: file, namespaces: NS, connect: () => (connects++, fake), logger: capturingLogger().logger, onWrongIdentity: () => {} });
    expect(await gate.ready()).toBe(fake);
    expect(await gate.ready()).toBe(fake);
    expect(connects).toBe(1);
    utimesSync(file, new Date(), new Date(Date.now() + 10_000));
    fake.wrong.add('*'); // the new file holds a different identity
    let table = '';
    const gate2 = new ClusterGate({ kubeconfigFile: file, namespaces: NS, connect: () => fake, logger: capturingLogger().logger, onWrongIdentity: (t) => (table = t) });
    expect(await gate2.ready()).toBeNull();
    expect(table).toContain('WRONG');
  });

  it('an expired token: says how to fix it, does not give up, recovers', async () => {
    const fake = new FakeCluster();
    fake.failures.push({ method: 'canI', status: 401, times: 2 });
    const { logger, lines } = capturingLogger();
    let wrong = 0;
    const gate = new ClusterGate({ kubeconfigFile: file, namespaces: NS, connect: () => fake, logger, onWrongIdentity: () => wrong++ });
    expect(await gate.ready()).toBeNull();
    expect(await gate.ready()).toBeNull();
    expect(lines.filter((l) => l.includes(TOKEN_EXPIRED))).toHaveLength(1); // not on every poll
    expect(await gate.ready()).toBe(fake);
    expect(wrong).toBe(0);
  });

  it('never logs the token or the kubeconfig, whatever goes wrong (rule 12)', async () => {
    const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.c2VjcmV0LXNpZ25hdHVyZQ';
    const real = path.join(dir, 'closed-port.kubeconfig');
    writeFileSync(
      real,
      `apiVersion: v1\nkind: Config\nclusters:\n  - name: c\n    cluster: { server: "https://127.0.0.1:1" }\nusers:\n  - name: u\n    user: { token: ${token} }\ncontexts:\n  - name: x\n    context: { cluster: c, user: u }\ncurrent-context: x\n`,
    );
    const { logger, lines } = capturingLogger();
    const gate = new ClusterGate({ kubeconfigFile: real, namespaces: NS, connect: createCluster, logger, onWrongIdentity: () => {} });
    expect(await gate.ready()).toBeNull();
    const all = lines.join('');
    expect(all).toContain('cannot use the cluster');
    expect(all).not.toContain(token);
    expect(all).not.toContain('Authorization');
  });
});

describe('cluster errors', () => {
  it('keep the status and the API message only: never headers, bodies or tokens', () => {
    const raw = Object.assign(new Error('HTTP-Code: 403\nHeaders: {"audit-id":"abc"}'), {
      code: 403,
      body: JSON.stringify({ kind: 'Status', message: 'pods is forbidden eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln\u001b[2J' }),
      headers: { 'audit-id': 'abc' },
    });
    const e = toClusterError(raw);
    expect(e).toBeInstanceOf(ClusterError);
    expect(e.status).toBe(403);
    expect(e.message).toBe('pods is forbidden [redacted] [2J');
    expect(e.transient).toBe(false);
    expect(toClusterError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toMatchObject({ status: null, transient: true });
    expect(toClusterError(Object.assign(new Error('x'), { code: 503, body: 'not json' }))).toMatchObject({ status: 503, message: 'HTTP 503', transient: true });
  });
});

describe('crash hook (drill 10)', () => {
  it('does nothing unless NODE_ENV is test', () => {
    for (const NODE_ENV of ['production', 'development', undefined, 'TEST']) {
      expect(crashHook({ NODE_ENV, RESPONDER_TEST_CRASH_AFTER: 'policy' })).toBeUndefined();
    }
    expect(crashHook({ NODE_ENV: 'test', RESPONDER_TEST_CRASH_AFTER: 'policy' })).toBe('policy');
    expect(crashHook({ NODE_ENV: 'test' })).toBeUndefined();
  });
});
