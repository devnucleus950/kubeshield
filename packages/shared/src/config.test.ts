import { describe, expect, it } from 'vitest';
import {
  apiConfigSchema,
  ConfigError,
  correlatorConfigSchema,
  ingestConfigSchema,
  parseConfig,
  watcherConfigSchema,
  withDatabase,
  workerConfigSchema,
} from './config.js';

const good = {
  INGEST_API_KEY: 'a'.repeat(32),
  INGEST_WATCHER_KEY: 'b'.repeat(32),
  REDIS_URL: 'redis://127.0.0.1:6379',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5433/kubeshield',
};

describe('parseConfig', () => {
  it('applies defaults and coerces numbers', () => {
    const c = parseConfig(ingestConfigSchema, { ...good, INGEST_PORT: '4100' });
    expect(c.INGEST_PORT).toBe(4100);
    expect(c.STREAM_MAXLEN).toBe(100_000);
    expect(c.LOG_LEVEL).toBe('info');
  });

  it('fails fast with a readable message naming the variable', () => {
    const { REDIS_URL: _omit, ...missing } = good;
    expect(() => parseConfig(ingestConfigSchema, missing)).toThrow(ConfigError);
    expect(() => parseConfig(ingestConfigSchema, missing)).toThrow(/REDIS_URL.*\(not set\)/);
  });

  it('rejects a weak API key and a bad port', () => {
    expect(() => parseConfig(ingestConfigSchema, { ...good, INGEST_API_KEY: 'short' })).toThrow(/INGEST_API_KEY/);
    expect(() => parseConfig(ingestConfigSchema, { ...good, INGEST_PORT: 'abc' })).toThrow(/INGEST_PORT/);
  });

  it('worker config does not need the API key', () => {
    const c = parseConfig(workerConfigSchema, { REDIS_URL: good.REDIS_URL, DATABASE_URL: good.DATABASE_URL });
    expect(c.WORKER_BATCH_SIZE).toBe(50);
    expect(c.WORKER_MAX_DELIVERIES).toBe(5);
  });

  it('ingest needs a watcher key, and it must differ from the runtime key', () => {
    const { INGEST_WATCHER_KEY: _omit, ...noWatcherKey } = good;
    expect(() => parseConfig(ingestConfigSchema, noWatcherKey)).toThrow(/INGEST_WATCHER_KEY.*\(not set\)/);
    expect(() => parseConfig(ingestConfigSchema, { ...good, INGEST_WATCHER_KEY: good.INGEST_API_KEY })).toThrow(
      /INGEST_WATCHER_KEY: must differ from INGEST_API_KEY/,
    );
  });

  it('worker rule settings have defaults and the namespace list is parsed', () => {
    const base = { REDIS_URL: good.REDIS_URL, DATABASE_URL: good.DATABASE_URL };
    const c = parseConfig(workerConfigSchema, base);
    expect(c.RULES_FILE).toBe('rules/detections.yaml');
    expect(c.SUPPRESSIONS_FILE).toBe('rules/suppressions.yaml');
    expect(c.PROTECTED_NAMESPACES).toEqual(['payments', 'platform']);
    expect(parseConfig(workerConfigSchema, { ...base, PROTECTED_NAMESPACES: ' a , b,,c ' }).PROTECTED_NAMESPACES).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(parseConfig(workerConfigSchema, { ...base, PROTECTED_NAMESPACES: '' }).PROTECTED_NAMESPACES).toEqual([]);
  });

  it('watcher config has safe defaults and needs its key', () => {
    const env = { INGEST_WATCHER_KEY: good.INGEST_WATCHER_KEY, DATABASE_URL: good.DATABASE_URL };
    const c = parseConfig(watcherConfigSchema, env);
    expect(c.WATCHER_KUBECONFIG).toBe('.kube/watcher.kubeconfig');
    expect(c.INGEST_URL).toBe('http://127.0.0.1:4000');
    expect(c.CONFIG_CHECK_SKIP_NAMESPACES).toEqual(['kube-system', 'kube-public', 'kube-node-lease', 'local-path-storage']);
    expect(() => parseConfig(watcherConfigSchema, { DATABASE_URL: good.DATABASE_URL })).toThrow(/INGEST_WATCHER_KEY/);
    expect(() => parseConfig(watcherConfigSchema, { ...env, INGEST_URL: 'not a url' })).toThrow(/INGEST_URL/);
  });
});

describe('withDatabase', () => {
  it('swaps only the database name', () => {
    expect(withDatabase(good.DATABASE_URL, 'kubeshield_test')).toBe('postgres://u:p@127.0.0.1:5433/kubeshield_test');
  });
});

describe('Phase 3 settings', () => {
  it('correlator: brief defaults', () => {
    const c = parseConfig(correlatorConfigSchema, { CORRELATOR_DATABASE_URL: 'postgres://ks_correlator:x@127.0.0.1:5433/kubeshield' });
    expect(c).toMatchObject({
      CORRELATOR_POLL_MS: 2000, CORRELATOR_BATCH_SIZE: 200, CORRELATOR_WAIT_ENRICH_SECONDS: 600, CORRELATOR_MAX_ATTEMPTS: 5,
      INCIDENT_QUIET_SECONDS: 900, INCIDENT_MIN_OPEN_SCORE: 25, INCIDENT_LINK_BACK_SECONDS: 3600,
      INCIDENT_MAX_DETECTIONS: 5000, SCORING_FILE: 'rules/scoring.yaml',
    });
  });

  it('correlator: needs its own database URL', () => {
    expect(() => parseConfig(correlatorConfigSchema, {})).toThrow(/CORRELATOR_DATABASE_URL/);
  });

  it('api: loopback by default, port 4100, limit 200; the key must be 32+ random bytes as hex', () => {
    const key = 'ab'.repeat(32);
    const c = parseConfig(apiConfigSchema, { API_DATABASE_URL: 'postgres://ks_api:x@h/db', API_READ_KEY: key });
    expect(c).toMatchObject({ API_HOST: '127.0.0.1', API_PORT: 4100, API_MAX_LIMIT: 200 });
    expect(() => parseConfig(apiConfigSchema, { API_DATABASE_URL: 'x', API_READ_KEY: 'short' })).toThrow(/API_READ_KEY/);
    expect(() => parseConfig(apiConfigSchema, { API_DATABASE_URL: 'x', API_READ_KEY: 'Z'.repeat(64) })).toThrow(/API_READ_KEY/);
  });
});
