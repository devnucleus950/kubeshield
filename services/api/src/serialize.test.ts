// Pure parts of the API: cursor, tree nesting, sanitising, loopback check, key comparison.
// ASCII-only source: hostile characters are built with String.fromCharCode.
import { describe, expect, it } from 'vitest';
import { safeEqual } from './auth.js';
import { isLoopback } from './config.js';
import { CMDLINE_MAX, decodeCursor, encodeCursor, nestTree, type ApiNode, type ProcessRow } from './serialize.js';
import { listQuerySchema } from './routes.js';

const ID = '0a0a0a0a-0000-4000-8000-0000000000aa';

describe('cursor', () => {
  it('round-trips the last_event_time and id', () => {
    const c = encodeCursor(new Date('2026-01-15T14:02:26.123Z'), ID);
    expect(c).toBe(`2026-01-15T14:02:26.123Z_${ID}`);
    expect(decodeCursor(c)).toEqual({ time: '2026-01-15T14:02:26.123Z', id: ID });
  });

  it('rejects anything else, including impossible dates and SQL', () => {
    for (const bad of ['', 'x', `2026-02-31T00:00:00.000Z_${ID}`, `2026-01-15T14:02:26Z_${ID}`, `2026-01-15T14:02:26.123Z_${ID}'--`, `2026-01-15T14:02:26.123Z_${ID.toUpperCase()}`]) {
      expect(decodeCursor(bad)).toBeNull();
    }
  });
});

describe('list query schema', () => {
  const schema = listQuerySchema(200);
  it('clamps an oversized limit instead of failing', () => {
    expect(schema.parse({ limit: '100000' }).limit).toBe(200);
    expect(schema.parse({ limit: '7' }).limit).toBe(7);
  });
  it('rejects bad values, unknown and repeated parameters', () => {
    for (const q of [{ limit: '0' }, { limit: '-1' }, { limit: '1.5' }, { limit: 'ten' }, { min_score: '101' }, { status: 'pending' },
      { namespace: 'Bad_NS' }, { namespace: 'a'.repeat(64) }, { api_key: 'x' }, { limit: ['1', '2'] }, { before: 'nope' }]) {
      expect(schema.safeParse(q).success).toBe(false);
    }
  });
});

const row = (over: Partial<ProcessRow> & Pick<ProcessRow, 'node_id' | 'pid'>): ProcessRow => ({
  container_id: 'c1',
  generation: 0,
  parent_node_id: null,
  parent_pid: null,
  parent_missing: false,
  stub: false,
  is_root: false,
  name: 'p',
  parent_name: null,
  exe_path: null,
  cmdline: null,
  first_seen: new Date(0),
  last_seen: new Date(0),
  detection_count: 0,
  detection_ids: [],
  ...over,
});

const shape = (nodes: ApiNode[]): unknown => nodes.map((n) => [n.pid, shape(n.children)]);

describe('nestTree', () => {
  it('nests children under parents, sorted by first_seen then pid, whatever the row order', () => {
    const rows = [
      row({ node_id: 1, pid: 1, stub: true }),
      row({ node_id: 2, pid: 214, parent_node_id: 1, first_seen: new Date(1) }),
      row({ node_id: 4, pid: 221, parent_node_id: 2, first_seen: new Date(3) }),
      row({ node_id: 3, pid: 220, parent_node_id: 2, first_seen: new Date(3) }),
    ];
    const expected = [[1, [[214, [[220, []], [221, []]]]]]];
    expect(shape(nestTree(rows))).toEqual(expected);
    expect(shape(nestTree([...rows].reverse()))).toEqual(expected);
    expect(nestTree(rows)[0]!.stub).toBe(true);
  });

  it('a node whose parent row is missing (cut by the cap) is a top-level root; a cycle never loops', () => {
    expect(shape(nestTree([row({ node_id: 5, pid: 50, parent_node_id: 999 })]))).toEqual([[50, []]]);
    const cyc = nestTree([row({ node_id: 1, pid: 1, parent_node_id: 2 }), row({ node_id: 2, pid: 2, parent_node_id: 1, first_seen: new Date(1) })]);
    // Which of the two ends up on top does not matter: both appear exactly once.
    expect(JSON.stringify(shape(cyc)).match(/\d+/g)!.sort()).toEqual(['1', '2']);
  });

  it('a 500-deep chain nests without recursion problems and keeps every node', () => {
    const rows = Array.from({ length: 500 }, (_, i) => row({ node_id: i + 1, pid: i + 1, parent_node_id: i === 0 ? null : i, first_seen: new Date(i) }));
    let n: ApiNode | undefined = nestTree(rows)[0];
    let depth = 0;
    while (n) {
      depth++;
      n = n.children[0];
    }
    expect(depth).toBe(500);
    expect(JSON.stringify(nestTree(rows)).length).toBeGreaterThan(0);
  });

  it('hostile command lines come out as safe, bounded, literal text', () => {
    const esc = String.fromCharCode(0x1b);
    const rlo = String.fromCharCode(0x202e);
    const zw = String.fromCharCode(0x200b);
    const cmd = `sh -c ${esc}[31mred${esc}[0m\r\nnext${rlo}gpj.exe${zw} {{7*7}} <script>`;
    const [n] = nestTree([row({ node_id: 1, pid: 9, cmdline: cmd, name: `ev${esc}[2Jil`, exe_path: '/bin/sh' })]);
    // The right-to-left override and zero-width space are deleted (not replaced), the
    // line break becomes a space, the template text stays literal.
    expect(n!.cmdline).toBe('sh -c red nextgpj.exe {{7*7}} <script>');
    expect(n!.name).toBe('evil');
    const [long] = nestTree([row({ node_id: 1, pid: 9, cmdline: 'y'.repeat(4096) })]);
    expect([...long!.cmdline!].length).toBeLessThanOrEqual(CMDLINE_MAX);
  });
});

describe('isLoopback and safeEqual', () => {
  it('only loopback addresses count', () => {
    for (const h of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1']) expect(isLoopback(h)).toBe(true);
    for (const h of ['0.0.0.0', '::', '192.168.1.5', '10.0.0.1', 'localhost', 'example.com', '']) expect(isLoopback(h)).toBe(false);
  });
  it('compares keys of any length', () => {
    expect(safeEqual('a'.repeat(64), 'a'.repeat(64))).toBe(true);
    expect(safeEqual('a'.repeat(64), 'a'.repeat(63))).toBe(false);
    expect(safeEqual('', 'a')).toBe(false);
  });
});
