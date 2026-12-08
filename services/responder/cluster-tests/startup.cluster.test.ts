// The real process: what it logs at startup (never a credential, rule 12), what it does with
// the wrong identity (drill 7), and that SIGTERM stops it even when its log reader has died.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KUBECONFIG } from './support.js';

const env = () => ({ ...process.env, NODE_ENV: 'development', RESPONDER_DATABASE_URL: process.env.RESPONDER_DATABASE_URL!.replace(/\/[^/]+$/, '/kubeshield_test'), RESPONSE_EXECUTE: 'false', RESPONDER_POLL_MS: '500', LOG_LEVEL: 'debug' });
const args = ['--import', 'tsx', 'services/responder/src/main.ts'];

function start() {
  const child = spawn(process.execPath, args, { env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const until = async (text: string) => {
    for (let i = 0; i < 200 && !output.includes(text); i++) await new Promise((r) => setTimeout(r, 100));
    expect(output).toContain(text);
  };
  return { child, exited, until, output: () => output };
}

const secrets = () => {
  const file = readFileSync(KUBECONFIG, 'utf8');
  return [/token: (\S+)/.exec(file)![1]!, /certificate-authority-data: (\S+)/.exec(file)![1]!, new URL(process.env.RESPONDER_DATABASE_URL!).password];
};

describe('the responder process', () => {
  it('starts, verifies its identity, logs no credential, and stops on SIGTERM', async () => {
    const p = start();
    await p.until('responder started');
    p.child.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    expect(p.output()).toContain('cluster identity verified');
    expect(p.output()).toContain('shutdown complete');
    for (const s of secrets()) expect(p.output()).not.toContain(s);
    expect(p.output()).not.toContain('eyJ');
  });

  it('still stops when whatever read its log is gone', async () => {
    const p = start();
    await p.until('responder started');
    p.child.stdout.destroy();
    p.child.stderr.destroy();
    p.child.kill('SIGTERM');
    const result = await Promise.race([p.exited, new Promise<string>((r) => setTimeout(() => r('still running'), 10_000))]);
    if (result === 'still running') p.child.kill('SIGKILL');
    expect(result).not.toBe('still running');
  });

  it('with the admin kubeconfig it exits 1 printing the table (drill 7)', () => {
    const r = spawnSync(process.execPath, args, { env: { ...env(), RESPONDER_KUBECONFIG: path.join(os.homedir(), '.kube/config') }, encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('WRONG  must be no  is yes  delete pods in payments');
    expect(r.stdout + r.stderr).not.toContain('client-key-data');
    expect(r.stdout + r.stderr).not.toContain('PRIVATE KEY');
  });
});
