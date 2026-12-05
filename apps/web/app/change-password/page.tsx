// Change your password. Required after a one-time password: until it is done, every
// /app page sends you here.
import type { Metadata } from 'next';
import { requirePageSession } from '../../lib/auth/guard';
import { ChangePasswordForm } from '../../components/ChangePasswordForm';
import { PublicHeader } from '../../components/PublicHeader';
import { SignOutButton } from '../../components/SignOutButton';
import styles from '../../components/AuthPanel.module.css';

export const metadata: Metadata = { title: 'Change password' };

export default async function ChangePasswordPage() {
  const session = await requirePageSession({ allowPendingPasswordChange: true });
  return (
    <>
      <PublicHeader links={false} />
      <main id="main" className={styles.page}>
        <section className={styles.panel} aria-labelledby="pw-title">
          <p className="marker">{session.mustChangePassword ? 'One-time password' : 'Account'}</p>
          <h1 id="pw-title" className={styles.title}>
            Change password
          </h1>
          <p className={styles.lead}>
            {session.mustChangePassword ? 'Choose your own password before you continue.' : 'Your other sessions will be signed out.'}
          </p>
          <ChangePasswordForm />
          <div className={styles.secondary}>
            <SignOutButton />
          </div>
        </section>
      </main>
    </>
  );
}
