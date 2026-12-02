import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { falcoEventSchema, normalize, sampleFalcoEvent } from '@kubeshield/shared';
import type { DetectionRow } from './detect.js';
import { buildDetectionInsert, buildInsert, isDataError, storeEvents, type StoreItem } from './store.js';

const event = (id: string): StoreItem => ({
  event: normalize(falcoEventSchema.parse(sampleFalcoEvent()), id, '2026-11-24T10:00:00.000Z'),
  enrichment: {
    origin: 'runtime',
    pod_uid: 'uid-1',
    workload_kind: 'Deployment',
    workload_name: 'payments',
    service_account: 'payments',
    node_name: 'kubeshield-worker',
    pod_labels: { app: 'payments' },
    workload_privileged: false,
    enrichment_status: 'enriched',
    enriched_at: '2026-11-24T10:00:00.000Z',
  },
  detectedAt: '2026-11-24T10:00:00.000Z',
  detections: [],
});
const COLUMNS = 34;

describe('buildInsert', () => {
  it('builds one multi-row insert with the right number of placeholders', () => {
    const { text, values } = buildInsert([event('a'), event('b')]);
    expect(values).toHaveLength(COLUMNS * 2);
    expect(text).toContain('$1,');
    expect(text).toContain(`$${COLUMNS + 23}::jsonb`); // raw of the second row
    expect(text).toContain('ON CONFLICT (event_id) DO NOTHING RETURNING event_id');
    expect(text.match(/\(\$/g)).toHaveLength(2); // two row groups
  });

  it('sends raw and pod_labels as JSON strings for the jsonb cast, plus the enrichment columns', () => {
    const { text, values } = buildInsert([event('a')]);
    expect(typeof values[22]).toBe('string');
    expect(JSON.parse(values[22] as string).rule).toBe('Terminal shell in container');
    expect(values.slice(23)).toEqual([
      'runtime', 'uid-1', 'Deployment', 'payments', 'payments', 'kubeshield-worker', '{"app":"payments"}',
      false, 'enriched', '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z',
    ]);
    expect(text).toContain('$30::jsonb'); // pod_labels
  });
});

describe('buildDetectionInsert', () => {
  it('builds one row per detection, idempotent per event and rule', () => {
    const d = {
      detection_id: 'd1', event_id: 'a', rule_id: 'KS-RT-001', rule_version: 1, category: 'shell_execution',
      stage: 'execution', technique: null, score_base: 40, score_final: 50, severity: 'medium',
      score_breakdown: [{ label: 'base score', delta: 40 }, { label: 'protected namespace', delta: 10 }],
      reason: 'r', suppressed: false, suppression_id: null,
    } as DetectionRow;
    const { text, values } = buildDetectionInsert([d, { ...d, detection_id: 'd2', rule_id: 'KS-RT-002' }]);
    expect(values).toHaveLength(28);
    expect(text).toContain('ON CONFLICT (event_id, rule_id) DO NOTHING');
    expect(text).toContain('$11::jsonb');
    expect(JSON.parse(values[10] as string)).toHaveLength(2);
  });
});

describe('isDataError', () => {
  it('treats SQLSTATE class 22/23 as bad data and everything else as infrastructure', () => {
    expect(isDataError({ code: '22021' })).toBe(true);
    expect(isDataError({ code: '23502' })).toBe(true);
    expect(isDataError({ code: '57P01' })).toBe(false);
    expect(isDataError({ code: 'ECONNREFUSED' })).toBe(false);
    expect(isDataError(new Error('boom'))).toBe(false);
  });
});

describe('storeEvents when Postgres vanishes mid-query', () => {
  // Regression: this used to crash the worker with an uncaught 'error' event
  // on the checked-out connection (found by the Postgres-outage drill).
  it('rejects with the failure instead of crashing the process', async () => {
    class DyingClient extends EventEmitter {
      released: unknown = 'not released';
      async query(sql: string): Promise<unknown> {
        if (sql === 'BEGIN' || sql === 'ROLLBACK') return {};
        queueMicrotask(() => this.emit('error', new Error('terminating connection due to administrator command')));
        throw Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
      }
      release(err?: Error): void {
        this.released = err ?? 'clean';
      }
    }
    const client = new DyingClient();
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(storeEvents(pool, [event('a')])).rejects.toThrow(/terminating connection/);
    await new Promise((r) => setTimeout(r, 10)); // let the emitted 'error' fire
    expect(client.released).toBeInstanceOf(Error); // connection discarded, not reused
    expect(client.listenerCount('error')).toBe(0); // we cleaned up our listener
  });
});
