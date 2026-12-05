// @vitest-environment jsdom
// Step 8: the graph page as a signed-in viewer (read API faked with the kill-chain incident):
// graph or text tree, the notice for big or cut trees, merged / unknown ids, API down, and
// the selected-process panel. Keyboard order and Enter are checked in a real browser by
// the Playwright suite (React Flow needs layout, which jsdom does not have).
import { cleanup, render, screen } from '@testing-library/react';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminPool, req, sessionFrom, testUsers, useTestSettings, type TestUsers } from './auth-helpers';
import { fakeApi, fakeState, fixtures } from './fake-api';

useTestSettings({ LOGIN_GLOBAL_MAX_FAILURES: '10000' });

class NotFound extends Error {}
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  notFound: () => {
    throw new NotFound();
  },
}));
const state = { token: null as string | null };
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n === 'ks_session' && state.token ? { value: state.token } : undefined) }),
  headers: async () => new Headers({ 'x-ks-path': '/app/incidents/x/graph' }),
}));
vi.mock('../../lib/api-client', async (orig) => ({ ...(await orig<typeof import('../../lib/api-client')>()), api: () => fakeApi }));

const session = await import('../../app/api/session/route');
const { db } = await import('../../lib/db');
const Page = (await import('../../app/app/incidents/[id]/graph/page')).default;
const { GraphView, SelectedPanel } = await import('../../components/graph/GraphView');
const { TimelineScale } = await import('../../components/graph/TimelineScale');
const { TextTree } = await import('../../components/story/TextTree');
const { LoadError } = await import('../../components/LoadError');
const { graphModel } = await import('../../lib/graph/layout');

const K = fixtures.killChain;
let admin: pg.Pool;
let users: TestUsers;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  admin = adminPool();
  users = testUsers(admin, 'web-graph-test.example');
  await users.make('vic', 'viewer');
  state.token = sessionFrom(await session.POST(req('/api/session', { method: 'POST', body: { email: users.email('vic'), password: 'correct horse battery' } })))!.split('=')[1]!;
});

afterEach(() => {
  cleanup();
  fakeState.fail = null;
  fakeApi.incident = original;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await users.cleanup();
  await admin.end();
  await db().end();
});

const original = fakeApi.incident;

function findAll(node: unknown, type: unknown, out: { props: Record<string, unknown> }[] = []) {
  if (Array.isArray(node)) for (const n of node) findAll(n, type, out);
  else if (node && typeof node === 'object' && 'props' in node) {
    const el = node as { type: unknown; props: Record<string, unknown> };
    if (el.type === type) out.push(el);
    findAll(el.props.children, type, out);
  }
  return out;
}

function texts(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(texts).join('');
  if (typeof node === 'object' && 'props' in node) return texts((node as { props: { children?: unknown } }).props.children);
  return '';
}

const page = (id: string, search: Record<string, string> = {}) => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve(search) });

describe('the graph page', () => {
  it('kill-chain: the graph with the layout from the server, top node selected, timeline to scale', async () => {
    const tree = await page(K.id);
    const g = findAll(tree, GraphView);
    expect(g).toHaveLength(1);
    const m = graphModel(K);
    expect(g[0]!.props).toMatchObject({ topId: m.topId, container: 'container bd967482d4f7' });
    expect(g[0]!.props.nodes).toEqual(m.nodes);
    expect(findAll(tree, TextTree)).toHaveLength(0);
    expect(findAll(tree, TimelineScale)).toHaveLength(1);
    expect(texts(findAll(tree, 'h1'))).toBe('One bash. Five children. Three at credential access or later.');
  });

  it('?view=text shows the text tree and a link back to the graph', async () => {
    const tree = await page(K.id, { view: 'text' });
    expect(findAll(tree, GraphView)).toHaveLength(0);
    expect(findAll(tree, TextTree)).toHaveLength(1);
    expect(findAll(tree, 'a').length + findAll(tree, (await import('next/link')).default).length).toBeGreaterThan(0);
    expect(texts(tree)).toContain('show as graph');
  });

  it('more than 150 processes: a notice and the text tree, no graph', async () => {
    const big = structuredClone(K);
    const bash = big.process_tree.roots[0]!.children[0]!;
    for (let k = 0; k < 160; k++) bash.children.push({ ...bash.children[0]!, node_id: 1000 + k, pid: 1000 + k, children: [] });
    fakeApi.incident = async () => big;
    const tree = await page(K.id);
    expect(findAll(tree, GraphView)).toHaveLength(0);
    expect(findAll(tree, TextTree)).toHaveLength(1);
    expect(texts(tree)).toContain('This incident has 167 processes, so the graph is not drawn.');
  });

  it('a tree the API cut short: notice and text tree', async () => {
    fakeApi.incident = async () => ({ ...K, process_tree: { ...K.process_tree, truncated: true } });
    const tree = await page(K.id);
    expect(findAll(tree, GraphView)).toHaveLength(0);
    expect(texts(tree)).toContain('The process tree was cut short when it was stored');
  });

  it('merged -> a link to the graph of the incident it joined; unknown and malformed -> 404', async () => {
    const t = await page('aaaaaaaa-0000-4000-8000-000000000001');
    expect(texts(t)).toContain('Open the graph of 2052edc6 →');
    await expect(page('bbbbbbbb-0000-4000-8000-000000000009')).rejects.toBeInstanceOf(NotFound);
    await expect(page('not-a-uuid')).rejects.toBeInstanceOf(NotFound);
  });

  it('API down -> the calm load error', async () => {
    fakeState.fail = 'unavailable';
    const tree = await page(K.id);
    expect(findAll(tree, LoadError)).toHaveLength(1);
    expect(findAll(tree, GraphView)).toHaveLength(0);
  });
});

describe('the selected-process panel and the server-rendered shell', () => {
  it('shows command, pid, parent, seen, rules, stage and score', () => {
    const m = graphModel(K);
    render(<SelectedPanel data={m.nodes.find((n) => n.id === m.topId)!.data} />);
    const p = screen.getByTestId('selected-process');
    expect(p.textContent).toContain('cat /etc/shadow');
    expect(p.textContent).toContain('pid220');
    expect(p.textContent).toContain('parentbash · 214');
    expect(p.textContent).toContain('seen08:27:45 UTC');
    expect(p.textContent).toContain('KS-RT-004 sensitive credential file read');
    expect(p.textContent).toContain('stagecredential access');
    expect(p.textContent).toContain('score80 · highest in incident');
  });

  it('before mount (what the server sends) the panel is there and the canvas is a placeholder', async () => {
    const { renderToString } = await import('react-dom/server');
    const m = graphModel(K);
    const html = renderToString(<GraphView nodes={m.nodes} edges={m.edges} topId={m.topId} container="container x" />);
    expect(html).toContain('Drawing the graph');
    expect(html).toContain('cat /etc/shadow');
    expect(html).not.toMatch(/style="/); // the CSP allows no inline style attributes
  });
});
