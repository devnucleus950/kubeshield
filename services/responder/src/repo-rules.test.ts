// Rules about the whole repository (security rules 3, 11, 12 and 16), checked by reading it.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Tracked and not-yet-tracked source files (git's own ignore rules apply). */
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
const source = files.filter((f) => /\.(ts|tsx|mts|js|mjs|cjs)$/.test(f) && !f.endsWith('.d.ts'));
const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8');
  } catch {
    return ''; // deleted but not yet committed
  }
};
const importsModule = (src: string, name: string) => new RegExp(`(from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*|^import\\s+)['"](node:)?${name}['"]`, 'm').test(src);
const isTest = (f: string) => /\.(test|spec)\.tsx?$|(^|\/)(tests|cluster-tests)\//.test(f);

describe('only the responder can change the cluster (rule 3)', () => {
  // The Phase 2 watcher is read-only; its files are allowed one by one, never by pattern.
  const ALLOWED = [
    'services/k8s-watcher/src/checks.test.ts',
    'services/k8s-watcher/src/extract.ts',
    'services/k8s-watcher/src/kube.ts',
    'services/k8s-watcher/src/sync.ts',
    'services/k8s-watcher/src/testPods.ts',
    'services/responder/src/k8s.ts',
  ];

  it('@kubernetes/client-node is imported by exactly these files', () => {
    expect(source.filter((f) => importsModule(read(f), '@kubernetes/client-node')).sort()).toEqual(ALLOWED);
  });

  it('only those two packages depend on it', () => {
    const withIt = files.filter((f) => f.endsWith('package.json') && read(f).includes('"@kubernetes/client-node"'));
    expect(withIt.sort()).toEqual(['services/k8s-watcher/package.json', 'services/responder/package.json']);
  });

  it('the web app never mentions a kubeconfig or cluster credential', () => {
    const offenders = source.filter((f) => f.startsWith('apps/web/') && !isTest(f) && /kubeconfig|KUBECONFIG|serviceaccount/i.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it('no committed manifest gives the responder cluster-wide rights', () => {
    for (const f of files.filter((x) => x.startsWith('k8s/responder/'))) expect(read(f), f).not.toMatch(/^\s*kind:\s*Cluster/m);
  });
});

describe('no shell commands from services (rule 11)', () => {
  it('no child_process in the code of services/ or apps/ (tests excepted)', () => {
    const offenders = source.filter((f) => /^(services|apps|packages)\//.test(f) && !isTest(f) && importsModule(read(f), 'child_process'));
    expect(offenders).toEqual([]);
  });
});

describe('private files stay private (rules 12 and 16)', () => {
  it('nothing under .kube/ or docs/ is tracked', () => {
    expect(execFileSync('git', ['ls-files', '.kube', 'docs'], { encoding: 'utf8' })).toBe('');
  });
  it('no tracked file holds a service account token', () => {
    const offenders = files.filter((f) => !f.startsWith('node_modules/') && /eyJhbGciOiJSUzI1NiIsImtpZCI6[A-Za-z0-9_-]{20,}/.test(read(f)));
    expect(offenders).toEqual([]);
  });
});
