// The signed-in shell. Checks the session here AND in every page (a layout is not
// re-run on every client navigation, so it cannot be the only check).
import type { ReactNode } from 'react';
import { requirePageSession } from '../../lib/auth/guard';

export default async function SignedInLayout({ children }: { children: ReactNode }) {
  await requirePageSession();
  return <>{children}</>;
}
