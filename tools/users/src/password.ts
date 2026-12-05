// Argon2id with @node-rs/argon2's defaults (m=19456 KiB, t=2, p=1: the OWASP
// recommendation). The stored string includes the algorithm, salt and parameters.
import { randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';

export function hashPassword(pw: string): Promise<string> {
  return hash(pw); // default algorithm: Argon2id
}

/** 18 random bytes, base64url: 24 characters. Shown once; the user must change it. */
export function oneTimePassword(): string {
  return randomBytes(18).toString('base64url');
}
