// Section 6 / 12.1: this project uses no NEXT_PUBLIC_ variables at all (Next.js would
// put their values into the browser bundle). Checked in the web app and in .env.example.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { read, rel, webFiles, WEB_ROOT } from './web-files';

describe('no NEXT_PUBLIC_ variables', () => {
  it('no web source file mentions NEXT_PUBLIC_', () => {
    const hits = webFiles(['.ts', '.tsx', '.js', '.mjs', '.json'])
      .filter((f) => !rel(f).startsWith('tests/'))
      .filter((f) => read(f).includes('NEXT_PUBLIC_'))
      .map(rel);
    expect(hits).toEqual([]);
  });

  it('.env.example defines none', () => {
    const example = readFileSync(`${WEB_ROOT}../../.env.example`, 'utf8');
    expect(example).not.toMatch(/^\s*NEXT_PUBLIC_/m);
  });
});
