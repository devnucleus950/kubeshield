// Roles (section 11). One ordered list; every check goes through requireRole.
//   viewer  < analyst < admin
// Phase 4: viewer and analyst can do the same things; admin can also manage users.
import 'server-only';

export const ROLES = ['viewer', 'analyst', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v);
}

const rank = (r: Role) => ROLES.indexOf(r);

/** True when the session's role is at least `min`. A missing session never passes. */
export function requireRole(session: { role: Role } | null | undefined, min: Role): boolean {
  if (!session || !isRole(session.role)) return false;
  return rank(session.role) >= rank(min);
}
