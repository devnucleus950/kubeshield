// The only words a sign-in failure may use (section 11 and 12.4): one message for an
// unknown email, a wrong password and a disabled account alike.
import 'server-only';

export const SIGN_IN_FAILED = 'Email or password is wrong';

export function tooManyAttempts(minutes: number): string {
  return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}
