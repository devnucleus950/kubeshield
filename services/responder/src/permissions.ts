// Exactly what the responder's identity may and may not do. One table, used twice: by the
// responder itself at every startup (self-check.ts) and by the cluster test, which asks
// the same questions with `kubectl auth can-i --as=...`.

export const SERVICE_ACCOUNT = 'system:serviceaccount:kubeshield-system:kubeshield-responder';

export interface PermissionCheck {
  verb: string;
  group: string;
  resource: string;
  subresource?: string;
  /** undefined means "in all namespaces". */
  namespace?: string;
  allowed: boolean;
}

export function permissionTable(namespaces: readonly string[]): PermissionCheck[] {
  const np = 'networking.k8s.io';
  const rows: PermissionCheck[] = [];
  for (const namespace of namespaces) {
    rows.push(
      { verb: 'get', group: '', resource: 'pods', namespace, allowed: true },
      { verb: 'patch', group: '', resource: 'pods', namespace, allowed: true },
      { verb: 'get', group: np, resource: 'networkpolicies', namespace, allowed: true },
      { verb: 'list', group: np, resource: 'networkpolicies', namespace, allowed: true },
      { verb: 'create', group: np, resource: 'networkpolicies', namespace, allowed: true },
      { verb: 'delete', group: np, resource: 'networkpolicies', namespace, allowed: true },
      { verb: 'delete', group: '', resource: 'pods', namespace, allowed: false },
      { verb: 'create', group: '', resource: 'pods', subresource: 'exec', namespace, allowed: false },
      { verb: 'get', group: '', resource: 'secrets', namespace, allowed: false },
      { verb: 'patch', group: 'apps', resource: 'deployments', namespace, allowed: false },
    );
  }
  rows.push(
    { verb: 'patch', group: '', resource: 'pods', namespace: 'kube-system', allowed: false },
    { verb: 'create', group: np, resource: 'networkpolicies', namespace: 'kube-system', allowed: false },
    { verb: 'list', group: '', resource: 'pods', allowed: false },
    { verb: '*', group: '*', resource: '*', allowed: false },
  );
  return rows;
}

export function describeCheck(c: PermissionCheck): string {
  const what = c.subresource ? `${c.resource}/${c.subresource}` : c.resource;
  return `${c.verb} ${what} in ${c.namespace ?? 'all namespaces'}`;
}
