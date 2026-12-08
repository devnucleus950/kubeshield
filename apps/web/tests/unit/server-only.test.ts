// Section 12.1: api-client.ts and everything under lib/auth/ start with
// `import 'server-only'`, so the build fails if a client component imports them.
// Client components ("use client") may not import them either.
import { describe, expect, it } from 'vitest';
import { read, rel, webFiles } from './web-files';

const firstCode = (src: string) =>
  src
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*'));

describe('server-only boundaries', () => {
  it('server modules start with import "server-only"', () => {
    const must = webFiles(['.ts']).filter((f) => /^lib\/(api-client|config|log|db|responses|response-routes|nav)\.ts$|^lib\/auth\//.test(rel(f)));
    expect(must.length).toBeGreaterThanOrEqual(3);
    for (const f of must) expect(firstCode(read(f)), rel(f)).toBe("import 'server-only';");
  });

  it('no client component imports a server module', () => {
    for (const f of webFiles(['.ts', '.tsx'])) {
      const src = read(f);
      if (firstCode(src) !== "'use client';") continue;
      expect(src, rel(f)).not.toMatch(/from ['"][./]*lib\/(api-client|config|log|db|auth\/|responses['"]|response-routes)/);
    }
  });

  it('no dangerouslySetInnerHTML, eval or new Function anywhere in the app', () => {
    for (const f of webFiles(['.ts', '.tsx'])) {
      if (rel(f).startsWith('tests/')) continue;
      const src = read(f);
      expect(src, rel(f)).not.toMatch(/dangerouslySetInnerHTML|\beval\s*\(|new Function\s*\(/);
    }
  });
});
