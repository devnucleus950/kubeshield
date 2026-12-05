// /api/admin/users (admins only; everyone else gets 404, so the endpoint's existence is
// not revealed; signed out gets 401).
//   GET    list users (no hashes, no sessions)
//   POST   {email, role}: add a user with a one-time password, returned ONCE in this response
//   PATCH  {id, action: "role", role} | {id, action: "disable" | "enable" | "logout_all"}
// POST and PATCH check the Origin. Every change is audited (lib/auth/users.ts).
import { z } from 'zod';
import { apiSession } from '../../../../lib/auth/guard';
import { requireRole, ROLES } from '../../../../lib/auth/roles';
import { addUser, changeRole, listUsers, logoutAll, setStatus, UserRuleError } from '../../../../lib/auth/users';
import type { Session } from '../../../../lib/auth/session';
import { webConfig } from '../../../../lib/config';
import { db } from '../../../../lib/db';
import { errorJson, json } from '../../../../lib/http';
import { log } from '../../../../lib/log';
import { isSameOrigin } from '../../../../lib/origin';
import { UUID_RE } from '../../../../lib/schemas';

const NOT_FOUND = () => errorJson(404, 'not_found', 'Not found');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;

const addBody = z
  .object({
    email: z
      .string()
      .max(254)
      .transform((e) => e.trim().toLowerCase())
      .refine((e) => EMAIL.test(e) && !/[\u0000-\u001f\u007f]/.test(e), 'not an email address'),
    role: z.enum(ROLES),
  })
  .strict();

const id = z.string().regex(UUID_RE).transform((s) => s.toLowerCase());
const patchBody = z.discriminatedUnion('action', [
  z.object({ id, action: z.literal('role'), role: z.enum(ROLES) }).strict(),
  z.object({ id, action: z.enum(['disable', 'enable', 'logout_all']) }).strict(),
]);

async function admin(request: Request, stateChanging: boolean): Promise<Session | Response> {
  if (stateChanging && !isSameOrigin(request.headers.get('origin'), webConfig().WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  const s = await apiSession(request);
  if (s instanceof Response) return s;
  if (!requireRole(s, 'admin')) return NOT_FOUND();
  return s;
}

function ruleError(err: unknown): Response {
  if (err instanceof UserRuleError) return errorJson(err.status, err.code, err.message);
  throw err;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

export async function GET(request: Request): Promise<Response> {
  const s = await admin(request, false);
  if (s instanceof Response) return s;
  return json({ users: await listUsers(db()) });
}

export async function POST(request: Request): Promise<Response> {
  const s = await admin(request, true);
  if (s instanceof Response) return s;
  const parsed = addBody.safeParse(await readJson(request));
  if (!parsed.success) return errorJson(400, 'bad_request', 'Give an email address and a role (viewer, analyst or admin)');
  try {
    const r = await addUser(db(), s.userId, parsed.data.email, parsed.data.role);
    log.info({ outcome: 'user_created', actor_id: s.userId, target_id: r.id, role: parsed.data.role }, 'admin: user added');
    return json({ id: r.id, email: parsed.data.email, role: parsed.data.role, one_time_password: r.oneTimePassword }, 201);
  } catch (err) {
    return ruleError(err);
  }
}

export async function PATCH(request: Request): Promise<Response> {
  const s = await admin(request, true);
  if (s instanceof Response) return s;
  const parsed = patchBody.safeParse(await readJson(request));
  if (!parsed.success) return errorJson(400, 'bad_request', 'Unknown change');
  const b = parsed.data;
  try {
    let result: Record<string, unknown>;
    if (b.action === 'role') result = await changeRole(db(), s.userId, b.id, b.role);
    else if (b.action === 'logout_all') result = { sessionsEnded: await logoutAll(db(), s.userId, b.id) };
    else result = await setStatus(db(), s.userId, b.id, b.action === 'disable' ? 'disabled' : 'active');
    log.info({ outcome: `user_${b.action}`, actor_id: s.userId, target_id: b.id }, 'admin: user changed');
    return json({ ok: true, ...result });
  } catch (err) {
    return ruleError(err);
  }
}
