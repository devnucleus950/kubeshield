// Client-address extraction, with and without trusted proxies.
import { describe, expect, it } from 'vitest';
import { clientAddress } from '../../lib/client-ip';
import { checkWebEnv } from '../../lib/env-schema';

describe('clientAddress', () => {
  it('with no trusted proxy, only the socket address counts', () => {
    expect(clientAddress('127.0.0.1', '203.0.113.9', [])).toBe('127.0.0.1');
    expect(clientAddress('::ffff:10.0.0.5', null, [])).toBe('10.0.0.5');
    expect(clientAddress(null, '203.0.113.9', [])).toBe('unknown');
  });

  it('from an untrusted peer the header is ignored even when proxies are listed', () => {
    expect(clientAddress('10.0.0.5', '203.0.113.9', ['10.0.0.1'])).toBe('10.0.0.5');
  });

  it('from a trusted proxy: the right-most address that is not a proxy', () => {
    const t = ['10.0.0.1', '10.0.0.2'];
    expect(clientAddress('10.0.0.1', '203.0.113.9', t)).toBe('203.0.113.9');
    expect(clientAddress('10.0.0.1', '6.6.6.6, 203.0.113.9, 10.0.0.2', t)).toBe('203.0.113.9'); // the left part is client-typed
    expect(clientAddress('10.0.0.1', '10.0.0.2', t)).toBe('10.0.0.1');
    expect(clientAddress('10.0.0.1', 'not-an-address', t)).toBe('10.0.0.1');
    expect(clientAddress('10.0.0.1', null, t)).toBe('10.0.0.1');
  });

  it('WEB_TRUSTED_PROXIES: empty by default, IP addresses only', () => {
    const ok = checkWebEnv({});
    expect(ok.ok && ok.env.WEB_TRUSTED_PROXIES).toEqual([]);
    const two = checkWebEnv({ WEB_TRUSTED_PROXIES: ' 127.0.0.1 , ::1 ' });
    expect(two.ok && two.env.WEB_TRUSTED_PROXIES).toEqual(['127.0.0.1', '::1']);
    for (const bad of ['10.0.0.0/8', 'proxy.local', '*']) expect(checkWebEnv({ WEB_TRUSTED_PROXIES: bad }).ok, bad).toBe(false);
  });
});
