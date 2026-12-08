import 'server-only';
// The count next to "responses" in the header: for admins only. If it cannot be read the
// page is shown without it.
import { requireRole, type Role } from './auth/roles';
import { responseSettings } from './config';
import { log } from './log';
import { awaitingCount } from './responses';

export async function awaitingFor(session: { role: Role }): Promise<number | undefined> {
  if (!requireRole(session, 'admin')) return undefined;
  try {
    return await awaitingCount(responseSettings().RESPONSE_REQUEST_TTL_MINUTES);
  } catch (err) {
    log.warn({ error: (err as Error).name }, 'could not count waiting responses');
    return undefined;
  }
}
