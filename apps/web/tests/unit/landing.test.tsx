// @vitest-environment jsdom
// Step 9: the landing page. Works with no session, makes no API call (static scan of
// everything it imports, plus fetch spied while it renders), the demo's static data equals
// the real kill-chain incident, and the demo tabs work with buttons and the keyboard.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtures } from './fake-api';

vi.mock('next/headers', () => ({
  cookies: async () => {
    throw new Error('the landing page must not read cookies or sessions');
  },
  headers: async () => new Headers(),
}));

const { default: Landing } = await import('../../app/page');
const { DemoTabs } = await import('../../components/landing/DemoTabs');
const { DEMO } = await import('../../lib/landing-demo');
const { GITHUB_URL } = await import('../../components/PublicHeader');

const WEB = path.resolve(process.cwd(), 'apps/web');
const K = fixtures.killChain;

afterEach(() => cleanup());

function texts(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(texts).join('');
  if (typeof node === 'object' && 'props' in node) return texts((node as { props: { children?: unknown } }).props.children);
  return '';
}

describe('the landing page', () => {
  it('renders without a session and without any request', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const tree = Landing();
    const t = texts(tree);
    expect(t).toContain('Twenty alerts. One story.');
    expect(t).toContain('See the demo');
    expect(t).toContain('Sign in');
    expect(t).toContain('From a raw event to a story a person can read.');
    expect(t).toContain('real Falco is next');
    expect(t).not.toContain('responses are next');
    expect(t).not.toMatch(/dashboard (is|are) next/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('imports nothing that can reach the API, the database or a session (static scan)', () => {
    const files = ['app/page.tsx', 'components/landing/DemoTabs.tsx', 'lib/landing-demo.ts', 'components/PublicHeader.tsx'];
    for (const f of files) {
      const src = readFileSync(path.join(WEB, f), 'utf8');
      expect(src, f).not.toMatch(/api-client|lib\/db|lib\/auth|fetch\(|WEB_API_URL|API_READ_KEY|:4100/);
    }
  });

  it('the GitHub link is the approved one, and it is the only external link', () => {
    const src = readFileSync(path.join(WEB, 'components/PublicHeader.tsx'), 'utf8') + readFileSync(path.join(WEB, 'app/page.tsx'), 'utf8');
    expect(GITHUB_URL).toBe('https://github.com/devnucleus950/kubeshield');
    expect(src.match(/https?:\/\/[^'"\s)]+/g)).toEqual([GITHUB_URL]);
  });
});

describe('demo data is the real kill-chain incident', () => {
  it('detections, score, stages, factor lines and explanation match the API fixture', () => {
    expect(DEMO.detections.map((d) => [d.time, d.rule, d.stage, d.score])).toEqual(K.detections.map((d) => [d.event_time.slice(11, 19), d.rule_id, d.stage, d.score]));
    expect(DEMO.score).toBe(K.risk_score);
    expect(DEMO.band).toBe(K.risk_band);
    expect([...DEMO.stages]).toEqual(K.stages);
    expect(DEMO.factors.map((f) => [f.key, f.points, f.label])).toEqual(K.risk_factors.map((f) => [f.key, f.points, f.label]));
    expect(DEMO.headline).toBe(K.explanation.headline);
    expect(DEMO.summary).toBe(K.explanation.summary);
    expect([...DEMO.whatToCheck]).toEqual(K.explanation.what_to_check.slice(0, 4));
    expect(DEMO.pod).toBe(K.pod);
    expect(DEMO.first).toBe(K.first_event_time.slice(11, 19));
    expect(DEMO.last).toBe(K.last_event_time.slice(11, 19));
  });

  it('every event line is a process, command line or connection of that incident', () => {
    const cmds = new Set<string>();
    const walk = (ns: typeof K.process_tree.roots) => ns.forEach((n) => (n.cmdline && cmds.add(n.cmdline), walk(n.children)));
    walk(K.process_tree.roots);
    const facts = K.explanation.timeline.map((e) => e.fact).join(' ');
    for (const e of DEMO.events) {
      if (e.kind === 'net') {
        const [ip, port] = e.text.split('-> ')[1]!.split(':');
        expect(facts).toMatch(new RegExp(`${ip!.replaceAll('.', '\\.')} (on )?port ${port}\\b`));
      } else expect(cmds.has(e.text), e.text).toBe(true);
    }
  });
});

describe('demo tabs', () => {
  it('Next and Back walk the four steps; Back is disabled first, Next last', () => {
    render(<DemoTabs />);
    const back = screen.getByRole('button', { name: '← Back' }) as HTMLButtonElement;
    const next = screen.getByRole('button', { name: 'Next step →' }) as HTMLButtonElement;
    expect(back.disabled).toBe(true);
    const titles: string[] = [];
    for (let k = 0; k < 4; k++) {
      titles.push(screen.getByTestId('demo-panel').querySelector('h3')!.textContent!);
      fireEvent.click(next);
    }
    expect(titles).toEqual([
      'The sensor reports everything, raw.',
      'Rules mark what is odd: 9 detections.',
      '9 detections on one pod become one incident.',
      'Possible credential theft with outbound command-and-control traffic.',
    ]);
    expect(next.disabled).toBe(true);
    fireEvent.click(back);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('3 · Incident');
  });

  it('tablist keyboard: arrows, Home and End move and focus; only the active tab is in the Tab order', () => {
    render(<DemoTabs />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1, -1]);
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tabs[1]!, { key: 'End' });
    expect(document.activeElement).toBe(tabs[3]);
    fireEvent.keyDown(tabs[3]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[3]);
    fireEvent.keyDown(tabs[3]!, { key: 'Home' });
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('demo-tab-0');
  });

  it('the detections step marks danger rows and lists all nine', () => {
    render(<DemoTabs />);
    fireEvent.click(screen.getByRole('tab', { name: '2 · Detections' }));
    const rows = screen.getByRole('table').querySelectorAll('tbody tr');
    expect(rows).toHaveLength(9);
    expect([...rows].filter((r) => r.className !== '')).toHaveLength(6);
  });
});
