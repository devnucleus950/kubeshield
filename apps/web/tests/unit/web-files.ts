// Lists the web app's own source files (no node_modules, no build output) for lint-style tests.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEB_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SKIP = new Set(['node_modules', '.next', 'test-results', 'playwright-report']);

export function webFiles(exts: readonly string[], dir = WEB_ROOT): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...webFiles(exts, full));
    else if (exts.some((e) => name.endsWith(e))) out.push(full);
  }
  return out;
}

export const rel = (f: string) => path.relative(WEB_ROOT, f);
export const read = (f: string) => readFileSync(f, 'utf8');
