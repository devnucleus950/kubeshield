// Passwords: Argon2id (@node-rs/argon2 defaults: m=19456 KiB, t=2, p=1), stored as the
// library's encoded string (algorithm, salt and parameters included).
// The policy below is a copy of tools/users/src/policy.ts; a test keeps them identical.
import 'server-only';
import { hash, verify } from '@node-rs/argon2';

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

export function hashPassword(pw: string): Promise<string> {
  return hash(pw);
}

// A real Argon2id hash with the same parameters, made once per process. Unknown emails
// are verified against it, so they cost the same time as known ones (no enumeration).
let dummy: Promise<string> | null = null;
export function dummyHash(): Promise<string> {
  if (!dummy) dummy = hash('kubeshield dummy password, never valid');
  return dummy;
}

/** Counts dummy verifications (tests check the dummy path really runs). */
export const dummyStats = { runs: 0 };

/**
 * Verifies a password. With no stored hash (unknown user) it still runs one Argon2
 * verification against the dummy hash and returns false. Passwords longer than the
 * maximum are checked against the dummy too (no stored password can be that long).
 */
export async function verifyPassword(stored: string | null, pw: string): Promise<boolean> {
  if (stored === null || pw.length > PASSWORD_MAX) {
    dummyStats.runs++;
    await verify(await dummyHash(), pw.slice(0, PASSWORD_MAX)).catch(() => false);
    return false;
  }
  try {
    return await verify(stored, pw);
  } catch {
    return false;
  }
}
