// The informer supervisor: client-node 2.0.2 informers stop after an error, so
// the watcher must restart them itself, with backoff, and say what happened.
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { errorStatus, Supervisor, type Startable } from './kube.js';

class FakeInformer implements Startable {
  starts = 0;
  #errorCb: (err?: unknown) => void = () => undefined;
  constructor(private readonly failures: unknown[]) {}
  on(_verb: 'error', cb: (err?: unknown) => void): void {
    this.#errorCb = cb;
  }
  async start(): Promise<void> {
    this.starts += 1;
    const failure = this.failures.shift();
    if (failure !== undefined) this.#errorCb(failure); // like client-node: report, then return
  }
  async stop(): Promise<void> {}
}

function capture() {
  const logs: Record<string, unknown>[] = [];
  return { logs, logger: pino({ level: 'info' }, { write: (l: string) => void logs.push(JSON.parse(l)) }) };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe('errorStatus', () => {
  it('reads ApiException.code or statusCode', () => {
    expect(errorStatus({ code: 401 })).toBe(401);
    expect(errorStatus({ statusCode: 403 })).toBe(403);
    expect(errorStatus(new Error('connect ECONNREFUSED'))).toBeUndefined();
    expect(errorStatus({ code: 'ECONNREFUSED' })).toBeUndefined();
  });
});

describe('Supervisor', () => {
  it('restarts after errors with growing waits, logs the attempt count, then reports recovery', async () => {
    const { logs, logger } = capture();
    const fake = new FakeInformer([new Error('connect ECONNREFUSED 127.0.0.1:6443'), new Error('connect ECONNREFUSED 127.0.0.1:6443')]);
    const s = new Supervisor('pods', fake, logger, { minMs: 1, maxMs: 4 });
    let synced = false;
    void s.synced.then(() => (synced = true));
    await s.start();
    await until(() => synced);
    expect(fake.starts).toBe(3);
    const warnings = logs.filter((l) => l.level === 40);
    expect(warnings.map((w) => [w.attempt, w.retry_in_ms])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(logs.at(-1)).toMatchObject({ msg: 'kubernetes API reachable again', after_attempts: 2 });
    expect(s.attempts).toBe(0);
    await s.stop();
  });

  it('says how to refresh the token on 401 or 403', async () => {
    const { logs, logger } = capture();
    const s = new Supervisor('pods', new FakeInformer([{ code: 401, message: 'Unauthorized' }]), logger, { minMs: 1, maxMs: 1 });
    await s.start();
    await until(() => logs.some((l) => l.level === 50));
    expect(logs.find((l) => l.level === 50)).toMatchObject({ status: 401, msg: expect.stringContaining('npm run k8s:watcher-kubeconfig') });
    await s.stop();
  });

  it('does not restart after stop()', async () => {
    const { logger } = capture();
    const fake = new FakeInformer([new Error('down'), new Error('down'), new Error('down')]);
    const s = new Supervisor('pods', fake, logger, { minMs: 20, maxMs: 20 });
    await s.start();
    await s.stop();
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.starts).toBe(1);
  });
});
