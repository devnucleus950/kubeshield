// Section 8 rule 8: only tokens in component CSS. A raw hex colour anywhere in the
// app's CSS or components (outside styles/tokens.css) fails here. Also rule 1 (square
// corners): border-radius is allowed only for the round live dot.
import { describe, expect, it } from 'vitest';
import { read, rel, webFiles } from './web-files';

const HEX = /#[0-9a-fA-F]{3,8}\b/g;

describe('design lint', () => {
  it('no raw hex colour outside styles/tokens.css', () => {
    const offenders: string[] = [];
    for (const f of webFiles(['.css', '.tsx', '.ts'])) {
      const r = rel(f);
      if (r === 'styles/tokens.css' || r.startsWith('tests/')) continue;
      // Strip URL fragments like href="#main" and "/#demo" before looking for colours.
      const text = read(f).replace(/["'`(]\/?#[a-z][\w-]*/g, '');
      const hits = text.match(HEX);
      if (hits) offenders.push(`${r}: ${hits.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  it('tokens.css defines every section 8 token for both themes', () => {
    const css = read(webFiles(['.css']).find((f) => rel(f) === 'styles/tokens.css')!);
    const tokens = ['bg', 'panel', 'line', 'text', 'muted', 'info', 'ok', 'signal', 'on-signal', 'signal-text', 'signal-soft', 'grid'];
    const dark = css.slice(0, css.indexOf("[data-theme='light']"));
    const light = css.slice(css.indexOf(":root[data-theme='light']"));
    for (const t of tokens) {
      expect(dark, `dark --${t}`).toMatch(new RegExp(`--${t}:`));
      expect(light, `light --${t}`).toMatch(new RegExp(`--${t}:`));
    }
    expect(dark).toMatch(/--bg: #14213D;/);
    expect(light).toMatch(/--signal-text: #A34B06;/);
  });

  it('border-radius only for the round live dot', () => {
    const offenders: string[] = [];
    for (const f of webFiles(['.css'])) {
      const lines = read(f).split('\n');
      lines.forEach((line, i) => {
        const m = /border-radius:\s*([^;]+);/.exec(line);
        if (m && m[1]!.trim() !== '0') {
          const before = lines.slice(Math.max(0, i - 6), i).join('\n');
          if (!/\.live-dot|\.dot\b/.test(before)) offenders.push(`${rel(f)}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
