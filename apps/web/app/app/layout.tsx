// The signed-in shell. Session checks arrive in step 4; each page renders its own
// header variant (see components/AppHeader.tsx).
import type { ReactNode } from 'react';

export default function SignedInLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
