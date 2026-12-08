// Against the real kind cluster: every row of the permission table, asked with
// `kubectl auth can-i --as=<the responder>`. Needs `npm run k8s:responder-creds` first.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { describeCheck, permissionTable, SERVICE_ACCOUNT } from '../src/permissions.js';

function canI(args: string[]): string {
  const r = spawnSync('kubectl', ['--context', 'kind-kubeshield', 'auth', 'can-i', ...args, `--as=${SERVICE_ACCOUNT}`], { encoding: 'utf8' });
  // Prints "yes" or "no" (exit 1 for no); warnings go to stderr.
  return r.stdout.trim().split(/\s/)[0] ?? '';
}

describe('responder RBAC (section 11 table)', () => {
  for (const c of permissionTable(['payments', 'batch', 'platform', 'legacy'])) {
    it(`${c.allowed ? 'may' : 'may NOT'} ${describeCheck(c)}`, () => {
      const resource = c.group && c.group !== '*' ? `${c.resource}.${c.group}` : c.resource;
      const args = [c.verb, resource];
      if (c.subresource) args.push(`--subresource=${c.subresource}`);
      if (c.namespace) args.push('-n', c.namespace);
      else args.push('--all-namespaces');
      expect(canI(args)).toBe(c.allowed ? 'yes' : 'no');
    });
  }
});
