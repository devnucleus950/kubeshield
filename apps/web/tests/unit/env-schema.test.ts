import { describe, expect, it } from 'vitest';
import { checkWebEnv } from '../../lib/env-schema';
import { isSameOrigin } from '../../lib/origin';

describe('web settings', () => {
  it('defaults to 127.0.0.1:3000', () => {
    const r = checkWebEnv({});
    expect(r.ok && r.env).toMatchObject({ WEB_HOST: '127.0.0.1', WEB_PORT: 3000, WEB_ORIGIN: 'http://127.0.0.1:3000' });
  });

  it('WEB_ORIGIN must be a bare origin', () => {
    for (const bad of ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000/app', 'not a url']) {
      const r = checkWebEnv({ WEB_ORIGIN: bad });
      expect(r.ok, bad).toBe(false);
    }
  });

  it('a bad port is named', () => {
    const r = checkWebEnv({ WEB_PORT: '99999' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.lines.join('\n')).toMatch(/WEB_PORT/);
  });
});

describe('Origin check', () => {
  const o = 'http://127.0.0.1:3000';
  it('only the exact origin passes', () => {
    expect(isSameOrigin(o, o)).toBe(true);
    for (const bad of [null, '', 'https://evil.example', 'http://localhost:3000', 'http://127.0.0.1:3000/', 'null', 'http://127.0.0.1:30000'])
      expect(isSameOrigin(bad, o), String(bad)).toBe(false);
  });
});
