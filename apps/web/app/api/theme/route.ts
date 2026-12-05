// POST /api/theme {"theme":"dark"|"light"}: stores the theme choice in the ks_theme cookie.
// Open to anyone (the landing and sign-in pages have the toggle too), but still a POST,
// so it must come from this app's own origin.
import { z } from 'zod';
import { webConfig } from '../../../lib/config';
import { errorJson, json } from '../../../lib/http';
import { isSameOrigin } from '../../../lib/origin';
import { THEME_COOKIE, THEME_MAX_AGE_SECONDS } from '../../../lib/theme';

const body = z.object({ theme: z.enum(['dark', 'light']) }).strict();

export async function POST(request: Request): Promise<Response> {
  const cfg = webConfig();
  if (!isSameOrigin(request.headers.get('origin'), cfg.WEB_ORIGIN)) return errorJson(403, 'forbidden', 'Forbidden');
  let parsed;
  try {
    parsed = body.safeParse(await request.json());
  } catch {
    return errorJson(400, 'bad_request', 'Bad request');
  }
  if (!parsed.success) return errorJson(400, 'bad_request', 'theme must be "dark" or "light"');
  const secure = cfg.WEB_ORIGIN.startsWith('https:') ? '; Secure' : '';
  return json({ theme: parsed.data.theme }, 200, {
    'Set-Cookie': `${THEME_COOKIE}=${parsed.data.theme}; Path=/; Max-Age=${THEME_MAX_AGE_SECONDS}; SameSite=Lax; HttpOnly${secure}`,
  });
}
