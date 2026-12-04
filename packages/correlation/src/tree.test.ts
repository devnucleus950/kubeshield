import { describe, expect, it } from 'vitest';
import { fixtureTreeInputs, loadFixture, shuffle } from './testing.js';
import { buildTree, treeDepth, type TreeInput, type TreeNode } from './tree.js';

const T0 = Date.parse('2026-01-15T14:00:00.000Z');
let seq = 0;
function ev(
  pid: number | null,
  ppid: number | null,
  name: string | null,
  opts: { t?: number; c?: string; cmd?: string | null; exe?: string | null; pname?: string | null; ids?: string[]; ancestors?: { pid: number; name: string | null }[] } = {},
): TreeInput {
  seq++;
  return {
    eventId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    eventTimeMs: T0 + (opts.t ?? seq) * 1000,
    containerId: opts.c ?? 'aaaaaaaaaaaa',
    process: {
      pid, ppid, name, parentName: opts.pname ?? null,
      exePath: opts.exe === undefined ? (name ? `/bin/${name}` : null) : opts.exe,
      cmdline: opts.cmd === undefined ? name : opts.cmd,
      pidView: pid === null ? null : 'container',
    },
    ancestors: opts.ancestors,
    detectionIds: opts.ids ?? [`d-${seq}`],
  };
}

const find = (nodes: TreeNode[], pid: number, generation = 0, c?: string) =>
  nodes.find((n) => n.pid === pid && n.generation === generation && (c === undefined || n.containerId === c))!;
const parentOf = (nodes: TreeNode[], n: TreeNode) => nodes.find((p) => p.nodeId === n.parentNodeId);

describe('buildTree', () => {
  it('single process: one root, not a stub, one detection', () => {
    const { nodes } = buildTree([ev(7, null, 'node')]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ pid: 7, generation: 0, isRoot: true, stub: false, parentMissing: false, detectionCount: 1, nodeId: 1 });
  });

  it('parent and child: the parent seen first is the parent', () => {
    const { nodes } = buildTree([ev(214, 1, 'bash', { t: 1 }), ev(220, 214, 'cat', { t: 2, pname: 'bash' })]);
    const cat = find(nodes, 220);
    expect(parentOf(nodes, cat)?.pid).toBe(214);
    expect(cat.isRoot).toBe(false);
  });

  it('missing parent: a parent never seen in its own event becomes an inferred stub', () => {
    const { nodes } = buildTree([ev(220, 214, 'cat', { pname: 'bash' })]);
    const stub = find(nodes, 214);
    expect(stub).toMatchObject({ stub: true, name: 'bash', cmdline: null, isRoot: true, detectionCount: 0 });
    expect(parentOf(nodes, find(nodes, 220))).toBe(stub);
  });

  it('a parent with no name at all still gets a stub (name unknown)', () => {
    const { nodes } = buildTree([ev(220, 999, 'cat')]);
    expect(find(nodes, 999)).toMatchObject({ stub: true, name: null });
  });

  it('PID 1 is always a root, even with a parent pid', () => {
    const { nodes } = buildTree([ev(1, 48001, 'sh')]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ isRoot: true, parentMissing: false });
  });

  it('grandparent from ancestors: stubs for each level, linked in order', () => {
    const { nodes } = buildTree([
      ev(300, 200, 'curl', { pname: 'bash', ancestors: [{ pid: 200, name: 'bash' }, { pid: 100, name: 'sh' }, { pid: 1, name: 'tini' }] }),
    ]);
    const curl = find(nodes, 300);
    const bash = parentOf(nodes, curl)!;
    const sh = parentOf(nodes, bash)!;
    const tini = parentOf(nodes, sh)!;
    expect([bash.pid, sh.pid, tini.pid]).toEqual([200, 100, 1]);
    expect([bash.stub, sh.stub, tini.stub]).toEqual([true, true, true]);
    expect(tini.isRoot).toBe(true);
  });

  it('ancestors are ignored when the first one is not the parent', () => {
    const { nodes } = buildTree([ev(300, 200, 'curl', { ancestors: [{ pid: 999, name: 'x' }, { pid: 100, name: 'sh' }] })]);
    expect(nodes.map((n) => n.pid).sort()).toEqual([200, 300]);
  });

  it('ancestor walk stops at 32 levels', () => {
    const ancestors = Array.from({ length: 100 }, (_, i) => ({ pid: 1000 + i, name: `p${i}` }));
    const { nodes } = buildTree([ev(5, 1000, 'leaf', { ancestors })]);
    expect(nodes.length).toBe(1 + 32);
    expect(treeDepth({ nodes, truncated: false, eventsWithoutProcess: 0 })).toBe(33);
  });

  it('stub upgraded when its own event arrives: same node, now observed', () => {
    const { nodes } = buildTree([ev(220, 214, 'cat', { t: 1, pname: 'bash' }), ev(214, 1, 'bash', { t: 2, cmd: 'bash -i' })]);
    expect(nodes.filter((n) => n.pid === 214)).toHaveLength(1);
    const bash = find(nodes, 214);
    expect(bash).toMatchObject({ stub: false, cmdline: 'bash -i', generation: 0, detectionCount: 1 });
    expect(parentOf(nodes, bash)?.pid).toBe(1); // and it linked its own parent
    expect(parentOf(nodes, find(nodes, 220))).toBe(bash);
  });

  it('a stub whose name differs is a new generation', () => {
    const { nodes } = buildTree([ev(220, 214, 'cat', { t: 1, pname: 'bash' }), ev(214, 1, 'python3', { t: 2 })]);
    expect(find(nodes, 214, 0).stub).toBe(true);
    expect(find(nodes, 214, 1)).toMatchObject({ stub: false, name: 'python3' });
  });

  it('PID reused with a different command: two generations under the same parent', () => {
    const { nodes } = buildTree([
      ev(214, 1, 'bash', { t: 1 }),
      ev(4242, 214, 'curl', { t: 2, cmd: 'curl x' }),
      ev(4242, 214, 'cat', { t: 9, cmd: 'cat /etc/shadow' }),
    ]);
    const g0 = find(nodes, 4242, 0);
    const g1 = find(nodes, 4242, 1);
    expect([g0.name, g1.name]).toEqual(['curl', 'cat']);
    expect(parentOf(nodes, g0)?.pid).toBe(214);
    expect(parentOf(nodes, g1)?.pid).toBe(214);
  });

  it('KNOWN LIMIT: PID reused by the same exe and command line is treated as one process', () => {
    // Accepted for Phase 3: nothing in the event tells the two apart.
    const { nodes } = buildTree([ev(4242, 214, 'curl', { t: 1, cmd: 'curl x' }), ev(4242, 214, 'curl', { t: 50, cmd: 'curl x' })]);
    const curls = nodes.filter((n) => n.pid === 4242);
    expect(curls).toHaveLength(1);
    expect(curls[0]!.detectionCount).toBe(2);
  });

  it('KNOWN LIMIT: a child re-parented to PID 1 keeps the first parent seen', () => {
    // Accepted for Phase 3: when bash exits, the kernel hands cat to PID 1; the tree keeps bash.
    const { nodes } = buildTree([ev(214, 1, 'bash', { t: 1 }), ev(220, 214, 'cat', { t: 2 }), ev(220, 1, 'cat', { t: 3 })]);
    expect(parentOf(nodes, find(nodes, 220))?.pid).toBe(214);
  });

  it('two containers in one pod: same pids, separate trees', () => {
    const { nodes } = buildTree([ev(214, 1, 'bash', { c: 'aaaaaaaaaaaa' }), ev(214, 1, 'bash', { c: 'bbbbbbbbbbbb' })]);
    expect(nodes.filter((n) => n.pid === 214)).toHaveLength(2);
    expect(nodes.filter((n) => n.isRoot && n.pid === 1)).toHaveLength(2);
    for (const n of nodes) if (n.parentNodeId !== null) expect(parentOf(nodes, n)!.containerId).toBe(n.containerId);
  });

  it('container restart: the new container id gets its own roots', () => {
    const { nodes } = buildTree([ev(214, 1, 'bash', { t: 1, c: 'aaaaaaaaaaaa' }), ev(214, 1, 'bash', { t: 100, c: 'cccccccccccc' })]);
    expect(find(nodes, 214, 0, 'cccccccccccc').generation).toBe(0);
    expect(parentOf(nodes, find(nodes, 214, 0, 'cccccccccccc'))!.containerId).toBe('cccccccccccc');
  });

  it('cycle attempt: the link is refused and parent_missing is set', () => {
    // 10's parent is 20; then 20 claims 10 as its parent.
    const { nodes } = buildTree([ev(10, 20, 'a', { t: 1 }), ev(20, 10, 'b', { t: 2 })]);
    const a = find(nodes, 10);
    const b = find(nodes, 20);
    expect(parentOf(nodes, a)).toBe(b);
    expect(b).toMatchObject({ parentNodeId: null, parentMissing: true, parentPid: 10, isRoot: true });
  });

  it('a process claiming itself as its parent is refused', () => {
    const { nodes } = buildTree([ev(10, 10, 'a')]);
    // A stub is not created for itself: the existing node would be its own parent.
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ parentMissing: true, isRoot: true });
  });

  it('events without a pid are counted, not placed', () => {
    const tree = buildTree([ev(null, null, null), ev(7, null, 'node')]);
    expect(tree.nodes).toHaveLength(1);
    expect(tree.eventsWithoutProcess).toBe(1);
  });

  it('600-node input hits the 500 cap: the earliest are kept, truncated is set', () => {
    const input = Array.from({ length: 600 }, (_, i) => ev(10 + i, null, `p${i}`, { t: i + 1 }));
    const tree = buildTree(input);
    expect(tree.truncated).toBe(true);
    expect(tree.nodes).toHaveLength(500);
    expect(Math.max(...tree.nodes.map((n) => n.pid))).toBe(10 + 499);
  });

  it('a tiny configured cap bites, and a child whose parent was dropped is marked parent_missing', () => {
    const tree = buildTree([ev(214, 1, 'bash', { t: 1 }), ev(220, 214, 'cat', { t: 2 }), ev(221, 214, 'curl', { t: 3 })], {
      maxNodes: 2, maxDepth: 32, maxCmdline: 4096,
    });
    expect(tree.truncated).toBe(true);
    expect(tree.nodes).toHaveLength(2);
    // The stub parent of pid 5 is first seen at the same instant and sorts after it (pid 9 > 5),
    // so with a cap of 1 the parent is dropped and the child says so.
    const one = buildTree([ev(5, 9, 'child', { t: 1 })], { maxNodes: 1, maxDepth: 32, maxCmdline: 4096 });
    expect(one.nodes).toEqual([expect.objectContaining({ pid: 5, parentMissing: true, isRoot: true, parentPid: 9 })]);
  });

  it('command lines are capped at 4096 characters', () => {
    const { nodes } = buildTree([ev(7, null, 'x', { cmd: 'a'.repeat(10_000) })]);
    expect(nodes[0]!.cmdline).toHaveLength(4096);
  });

  it('the same event delivered twice changes nothing', () => {
    const a = ev(7, 1, 'x');
    expect(buildTree([a, a])).toEqual(buildTree([a]));
  });

  it('PROPERTY: the same events in 20 shuffled orders give the identical tree', () => {
    const input = [
      ...fixtureTreeInputs(loadFixture('kill-chain')),
      ...fixtureTreeInputs(loadFixture('pid-reuse')).map((e) => ({ ...e, containerId: 'dddddddddddd' })),
      ev(10, 20, 'a', { t: 3 }), ev(20, 10, 'b', { t: 4 }), // a cycle attempt
      ev(500, 400, 'leaf', { t: 3, ancestors: [{ pid: 400, name: 'p' }, { pid: 300, name: 'gp' }] }),
      ev(400, 300, 'p', { t: 5 }),
    ];
    const expected = buildTree(input);
    for (let seed = 1; seed <= 20; seed++) expect(buildTree(shuffle(input, seed))).toEqual(expected);
  });
});

describe('fixture trees', () => {
  it('kill-chain: [sh] 1 -> bash 214 -> five children; at least three levels deep', () => {
    const tree = buildTree(fixtureTreeInputs(loadFixture('kill-chain')));
    expect(treeDepth(tree)).toBeGreaterThanOrEqual(3);
    const sh = find(tree.nodes, 1);
    expect(sh).toMatchObject({ stub: true, name: 'sh', isRoot: true });
    const bash = find(tree.nodes, 214);
    expect(parentOf(tree.nodes, bash)).toBe(sh);
    const kids = tree.nodes.filter((n) => n.parentNodeId === bash.nodeId).map((n) => n.pid);
    expect(kids).toEqual([217, 218, 220, 221, 222]);
    expect(tree.nodes.reduce((s, n) => s + n.detectionCount, 0)).toBe(9);
  });

  it('pid-reuse: two nodes for 4242 (generations 0 and 1) under the same bash', () => {
    const tree = buildTree(fixtureTreeInputs(loadFixture('pid-reuse')));
    const reused = tree.nodes.filter((n) => n.pid === 4242);
    expect(reused.map((n) => n.generation)).toEqual([0, 1]);
    expect(new Set(reused.map((n) => parentOf(tree.nodes, n)?.pid))).toEqual(new Set([214]));
  });

  it('two-pods: each pod tree holds only its own container', () => {
    const f = loadFixture('two-pods');
    for (const pod of f.pods) {
      const tree = buildTree(fixtureTreeInputs(f, pod.pod_uid));
      expect(new Set(tree.nodes.map((n) => n.containerId))).toEqual(new Set([pod.container_id]));
    }
  });
});
