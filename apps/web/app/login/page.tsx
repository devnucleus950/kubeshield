// Sign-in: one centred panel on the grid. A visitor who is already signed in goes
// straight to the incidents list. ?next= is checked by safeNext (local /app paths only).
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { currentSession } from '../../lib/auth/guard';
import { safeNext } from '../../lib/next-path';
import { LoginForm } from '../../components/LoginForm';
import { PublicHeader } from '../../components/PublicHeader';
import styles from '../../components/AuthPanel.module.css';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).next;
  const next = safeNext(typeof raw === 'string' ? raw : null);
  const session = await currentSession();
  if (session) redirect(session.mustChangePassword ? '/change-password' : '/app/incidents');
  return (
    <>
      <PublicHeader />
      <main id="main" className={styles.page}>
        <section className={styles.panel} aria-labelledby="signin-title">
          <p className="marker">KubeShield</p>
          <h1 id="signin-title" className={styles.title}>
            Sign in
          </h1>
          <p className={styles.lead}>Read the incidents KubeShield has put together.</p>
          <LoginForm next={next} />
        </section>
      </main>
    </>
  );
}
