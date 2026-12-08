// /app/admin/users: admins only. Everyone else gets the normal 404 page (not 403), so
// the page's existence is not revealed.
import type { Metadata } from 'next';
import { AppHeader } from '../../../../components/AppHeader';
import { UsersAdmin } from '../../../../components/UsersAdmin';
import { requirePageRole } from '../../../../lib/auth/guard';
import { listUsers } from '../../../../lib/auth/users';
import { db } from '../../../../lib/db';
import { awaitingFor } from '../../../../lib/nav';
import styles from '../../../../components/UsersAdmin.module.css';

export const metadata: Metadata = { title: 'Users' };

export default async function UsersPage() {
  const session = await requirePageRole('admin');
  const users = await listUsers(db());
  const active = users.filter((u) => u.status === 'active').length;
  return (
    <>
      <AppHeader variant="nav" active="users" showUsers awaiting={await awaitingFor(session)} />
      <main id="main" className={styles.page}>
        <p className="marker">01 / Users</p>
        <h1 className={styles.headline}>
          {active === 1 ? 'One person can sign in.' : `${active} people can sign in.`}
        </h1>
        <UsersAdmin users={users} selfId={session.userId} />
      </main>
    </>
  );
}
