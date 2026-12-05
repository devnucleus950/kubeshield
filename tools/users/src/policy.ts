// Password and email rules (section 11). The web app has its own copy in
// apps/web/lib/auth/password.ts (it imports no workspace package); a test checks the
// two copies are identical.
export const ROLES = ['viewer', 'analyst', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/** Common passwords long enough to pass the length rule. Compared case-insensitively. */
export const COMMON_PASSWORDS: readonly string[] = [
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456123456',
  '111111111111',
  '000000000000',
  'aaaaaaaaaaaa',
  'abcdefghijkl',
  'abc123456789',
  'qwerty123456',
  'qwertyuiop12',
  'qwertyuiopasdfgh',
  '1q2w3e4r5t6y',
  'password1234',
  'password12345',
  'password123456',
  'passwordpassword',
  'iloveyou1234',
  'welcome12345',
  'administrator',
];

/** Returns why a password is refused, or null when it is fine. Never echoes the password. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN) return `must be at least ${PASSWORD_MIN} characters`;
  if (pw.length > PASSWORD_MAX) return `must be at most ${PASSWORD_MAX} characters`;
  if (COMMON_PASSWORDS.includes(pw.toLowerCase())) return 'is one of the most common passwords; choose another';
  return null;
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;

/** Lower-cased and trimmed; null when it does not look like an email. */
export function normalizeEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) && !/[\u0000-\u001f\u007f]/.test(e) ? e : null;
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}
