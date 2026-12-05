// CSRF guard for state-changing requests: the Origin header must be exactly the app's
// own origin. A missing Origin is refused too (every current browser sends it on POST).
export function isSameOrigin(originHeader: string | null, expected: string): boolean {
  if (!originHeader) return false;
  return originHeader === expected;
}
