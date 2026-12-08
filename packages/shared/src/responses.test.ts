// Phase 5 settings: the safety switch and the namespace allowlist.
import { describe, expect, it } from 'vitest';
import { responderConfigSchema } from './config.js';
import { isDns1123Label, isDns1123Subdomain } from './responses.js';

const base = { RESPONDER_DATABASE_URL: 'postgres://ks_responder:x@127.0.0.1:5433/db' };
const parse = (env: Record<string, string>) => responderConfigSchema.safeParse({ ...base, ...env });

describe('RESPONSE_EXECUTE (rule 6)', () => {
  it('is off by default', () => {
    expect(parse({}).data?.RESPONSE_EXECUTE).toBe(false);
  });
  it('only the exact string "true" turns it on', () => {
    expect(parse({ RESPONSE_EXECUTE: 'true' }).data?.RESPONSE_EXECUTE).toBe(true);
    for (const v of ['TRUE', 'True', '1', 'yes', 'on', ' true', 'true ', '', 'false']) {
      expect(parse({ RESPONSE_EXECUTE: v }).data?.RESPONSE_EXECUTE, JSON.stringify(v)).toBe(false);
    }
  });
});

describe('RESPONSE_NAMESPACES (rule 5)', () => {
  it('defaults to the demo namespaces', () => {
    expect(parse({}).data?.RESPONSE_NAMESPACES).toEqual(['payments', 'batch', 'platform', 'legacy']);
  });
  it('refuses system namespaces and KubeShield\'s own, wherever they appear in the list', () => {
    for (const ns of ['kube-system', 'kube-public', 'kube-node-lease', 'local-path-storage', 'kubeshield-system']) {
      expect(parse({ RESPONSE_NAMESPACES: `payments,${ns}` }).success, ns).toBe(false);
    }
  });
  it('refuses an empty list, wildcards and bad names', () => {
    for (const v of ['', '*', 'Payments', 'a b', '../x', 'a'.repeat(64)]) expect(parse({ RESPONSE_NAMESPACES: v }).success, v).toBe(false);
  });
});

describe('DNS-1123 names (rule 11)', () => {
  it('accepts real names and refuses anything with path or shell characters', () => {
    expect(isDns1123Label('payments')).toBe(true);
    expect(isDns1123Subdomain('payments-7fbb7fc75c-kwwxv')).toBe(true);
    for (const bad of ['', '-a', 'a-', 'a/b', 'a;b', 'a b', 'A', 'a..b']) expect(isDns1123Subdomain(bad), bad).toBe(false);
  });
});
