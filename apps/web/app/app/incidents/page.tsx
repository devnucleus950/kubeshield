// Incidents list. Filled in at step 6.
import { AppHeader } from '../../../components/AppHeader';
import { requirePageSession } from '../../../lib/auth/guard';
import { requireRole } from '../../../lib/auth/roles';

export default async function IncidentsPage() {
  const session = await requirePageSession();
  return (
    <>
      <AppHeader variant="nav" active="incidents" showUsers={requireRole(session, 'admin')} />
      <main id="main" />
    </>
  );
}
