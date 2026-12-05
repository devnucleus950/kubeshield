// One-line JSON logs for the web server. Callers pass only safe fields: never
// passwords, tokens, cookies, the API key or request bodies (section 12.12).
import 'server-only';

type Fields = Record<string, string | number | boolean | null | undefined>;

function write(level: 'info' | 'warn' | 'error', fields: Fields, msg: string): void {
  const line = JSON.stringify({ level, time: new Date().toISOString(), service: 'web', ...fields, msg });
  if (level === 'info') console.log(line);
  else console.error(line);
}

export const log = {
  info: (fields: Fields, msg: string) => write('info', fields, msg),
  warn: (fields: Fields, msg: string) => write('warn', fields, msg),
  error: (fields: Fields, msg: string) => write('error', fields, msg),
};
