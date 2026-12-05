import { describe, expect, it } from 'vitest';
import { COMMON_PASSWORDS, isRole, normalizeEmail, PASSWORD_MAX, PASSWORD_MIN, passwordProblem } from './policy.js';
import { oneTimePassword } from './password.js';

describe('password policy', () => {
  it('12 to 128 characters, nothing else required', () => {
    expect(passwordProblem('a'.repeat(PASSWORD_MIN - 1))).toMatch(/at least 12/);
    expect(passwordProblem('correct horse')).toBeNull();
    expect(passwordProblem('x'.repeat(PASSWORD_MAX))).toBeNull();
    expect(passwordProblem('x'.repeat(PASSWORD_MAX + 1))).toMatch(/at most 128/);
  });

  it('refuses the 20 common passwords, in any case', () => {
    expect(COMMON_PASSWORDS).toHaveLength(20);
    expect(new Set(COMMON_PASSWORDS).size).toBe(20);
    for (const p of COMMON_PASSWORDS) {
      expect(p.length).toBeGreaterThanOrEqual(PASSWORD_MIN);
      expect(passwordProblem(p)).toMatch(/common/);
      expect(passwordProblem(p.toUpperCase())).toMatch(/common/);
    }
  });

  it('a problem message never contains the password', () => {
    for (const p of ['short', 'password1234', 'y'.repeat(200)]) expect(passwordProblem(p)).not.toContain(p);
  });

  it('one-time passwords are 24 url-safe characters, random, and pass the policy', () => {
    const a = oneTimePassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(oneTimePassword()).not.toBe(a);
    expect(passwordProblem(a)).toBeNull();
  });
});

describe('emails and roles', () => {
  it('lower-cases and trims; refuses junk', () => {
    expect(normalizeEmail('  Ada@Example.IO ')).toBe('ada@example.io');
    for (const bad of ['', 'no-at', '@x.io', 'a@', 'a b@x.io', 'a@b@c', `a\u0000@x.io`, `${'a'.repeat(65)}@x.io`]) expect(normalizeEmail(bad), bad).toBeNull();
  });

  it('three roles', () => {
    expect(['viewer', 'analyst', 'admin'].every(isRole)).toBe(true);
    for (const bad of ['Admin', 'root', '', null, 1]) expect(isRole(bad)).toBe(false);
  });
});
