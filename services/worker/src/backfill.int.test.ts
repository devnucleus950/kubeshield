// The backfill job (step 9) against Redis and Postgres (docker compose up -d;
// kubeshield_test and a prefixed stream).
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodePayload, falcoEventSchema, sampleFalcoEvent, streamNames, withDatabase } from '@kubeshield/shared';
import { runBackfill } from './backfill.js';
import { processBatch, type Ctx, type Entry } from './batch.js';
import type { DetectionCtx } from './detect.js';
import { RuleWatcher } from './rules.js';
import { ensureGroup } from './streamIo.js';

const prefix = `test:backfill:${randomUUID()}:`;
const names = streamNames(prefix);
const url = withDatabase(process.env.DATABASE_URL ?? '', 'kubeshield_test');
const logger = pino({ level: 'silent' });
let redis: Redis;
let pool: pg.Pool;
let detection: DetectionCtx;
const podUids: string[] = [];

async function send(containerId: string, extra: Record<string, unknown> = {}): Promise<Entry[]> {
  const event = falcoEventSchema.parse(
    sampleFalcoEvent({
      rule: 'Read sensitive file untrusted',
      priority: 'Error',
      output_fields: { 'k8s.ns.name': 'payments', 'k8s.pod.name': 'p', 'container.id': containerId, 'proc.name': 'cat', 'fd.name': '/etc/shadow', ...extra },
    }),
  );
  await redis.xadd(names.raw, '*', 'event_id', randomUUID(), 'payload', encodePayload(event, new Date()));
  await ensureGroup(redis, names);
  const raw = (await redis.call('XREADGROUP', 'GROUP', names.group, 't', 'COUNT', 100, 'STREAMS', names.raw, '>')) as [string, [string, string[]][]][];
  return raw[0]![1].map(([id, f]) => ({ id, fields: { event_id: f[1]!, payload: f[3]! } }));
}

async function addWorkload(fullId: string, privileged: boolean): Promise<string> {
  const uid = `test-backfill-${randomUUID()}`;
  podUids.push(uid);
  await pool.query(
    `INSERT INTO workloads (pod_uid, namespace, pod_name, owner_kind, owner_name, any_privileged) VALUES ($1, 'payments', 'p', 'Deployment', 'late-app', $2)`,
    [uid, privileged],
  );
  await pool.query(
    `INSERT INTO workload_containers (container_id, container_id_short, pod_uid, container_name, kind, image) VALUES ($1, $2, $3, 'app', 'app', 'img:1')`,
    [fullId, fullId.slice(0, 12), uid],
  );
  return uid;
}

const ctx = (over: Partial<Ctx> = {}): Ctx => ({ redis, pool, names, maxDeliveries: 5, logger, detection, ...over });
const event = async () => (await pool.query('SELECT enrichment_status, workload_name, workload_privileged, detected_at FROM events')).rows[0];
const scores = async () => (await pool.query('SELECT rule_id, score_final, score_breakdown FROM detections ORDER BY rule_id')).rows;

beforeAll(async () => {
  redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  pool = new pg.Pool({ connectionString: url, max: 4 });
  const rules = new RuleWatcher({ rulesFile: 'rules/detections.yaml', suppressionsFile: 'rules/suppressions.yaml', pollMs: 60_000, logger });
  await rules.start();
  rules.stop();
  detection = { rules, protectedNamespaces: new Set(['payments', 'platform']) };
});
beforeEach(async () => {
  await pool.query('TRUNCATE events CASCADE');
  await redis.del(names.raw, names.dead);
});
afterAll(async () => {
  await pool.query('TRUNCATE events CASCADE');
  await pool.query('DELETE FROM workloads WHERE pod_uid = ANY($1)', [podUids]);
  await redis.del(names.raw, names.dead);
  await redis.quit();
  await pool.end();
});

describe('backfill: late enrichment', () => {
  it('an event that arrived before its pod was known is enriched later and rescored', async () => {
    const fullId = randomBytes(32).toString('hex');
    await processBatch(ctx(), await send(fullId.slice(0, 12)), false);
    expect(await event()).toMatchObject({ enrichment_status: 'missing', workload_name: null });
    expect((await scores()).map((d) => [d.rule_id, d.score_final])).toEqual([['KS-RT-004', 80]]); // 70 + protected namespace

    await addWorkload(fullId, true); // the watcher catches up: a privileged workload
    const r = await runBackfill({ pool, logger, detection });
    expect(r).toMatchObject({ lateChecked: 1, lateEnriched: 1 });
    expect(await event()).toMatchObject({ enrichment_status: 'enriched', workload_name: 'late-app', workload_privileged: true });
    const [d] = await scores();
    expect(d.score_final).toBe(90); // + privileged workload, which was unknown before
    expect(d.score_breakdown.map((c: { label: string }) => c.label)).toEqual(['base score', 'protected namespace', 'privileged workload']);
  });

  it('an event still unknown after 10 minutes stays missing for good', async () => {
    const fullId = randomBytes(32).toString('hex');
    await processBatch(ctx(), await send(fullId.slice(0, 12)), false);
    await pool.query(`UPDATE events SET received_at = now() - interval '11 minutes'`);
    await addWorkload(fullId, false);
    const r = await runBackfill({ pool, logger, detection });
    expect(r.lateChecked).toBe(0);
    expect((await event()).enrichment_status).toBe('missing');
  });

  it('two workers running backfill at once never take the same rows', async () => {
    const ids = Array.from({ length: 6 }, () => randomBytes(32).toString('hex'));
    for (const id of ids) await processBatch(ctx(), await send(id.slice(0, 12)), false);
    for (const id of ids) await addWorkload(id, false);
    const [a, b] = await Promise.all([runBackfill({ pool, logger, detection }), runBackfill({ pool, logger, detection })]);
    expect(a.lateEnriched + b.lateEnriched).toBe(6);
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM detections WHERE rule_id = 'KS-RT-004'`);
    expect(rows[0].n).toBe(6);
  });
});

describe('backfill: missed detection', () => {
  it('an event stored without detection (no rules at the time) is detected once it is a minute old', async () => {
    await processBatch(ctx({ detection: { ...detection, rules: { current: () => null } } }), await send('host'), false);
    expect((await event()).detected_at).toBeNull();

    expect((await runBackfill({ pool, logger, detection })).redetected).toBe(0); // too recent: the worker may still be on it
    await pool.query(`UPDATE events SET received_at = now() - interval '2 minutes'`);
    const r = await runBackfill({ pool, logger, detection });
    expect(r.redetected).toBe(1);
    expect((await event()).detected_at).toBeInstanceOf(Date);
    expect((await scores()).map((d) => d.rule_id)).toEqual(['KS-RT-004']);
  });

  it('does nothing while no rules are loaded', async () => {
    const r = await runBackfill({ pool, logger, detection: { ...detection, rules: { current: () => null } } });
    expect(r).toEqual({ lateChecked: 0, lateEnriched: 0, redetected: 0, detections: 0 });
  });
});
