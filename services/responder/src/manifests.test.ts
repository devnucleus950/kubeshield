// The RBAC manifests, read as data: namespaced Roles only, with exactly the brief's rules,
// in exactly the default RESPONSE_NAMESPACES.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

type Doc = { kind: string; metadata: { name: string; namespace: string }; rules?: unknown; roleRef?: unknown; subjects?: unknown };
const load = (file: string): Doc[] => parseAllDocuments(readFileSync(`k8s/responder/${file}`, 'utf8')).map((d) => d.toJS() as Doc);
const defaultNamespaces = /^RESPONSE_NAMESPACES=(.*)$/m.exec(readFileSync('.env.example', 'utf8'))?.[1]?.split(',');

describe('k8s/responder manifests', () => {
  const all = [...load('serviceaccount.yaml'), ...load('role.yaml'), ...load('rolebinding.yaml')];

  it('holds no cluster-wide object', () => {
    expect(all.map((d) => d.kind).filter((k) => k.startsWith('Cluster'))).toEqual([]);
  });

  it('one Role and one RoleBinding per allowed namespace, no others', () => {
    for (const kind of ['Role', 'RoleBinding']) {
      expect(all.filter((d) => d.kind === kind).map((d) => d.metadata.namespace), kind).toEqual(defaultNamespaces);
    }
  });

  it('every Role has exactly the two rules of section 11', () => {
    for (const role of all.filter((d) => d.kind === 'Role')) {
      expect(role.rules).toEqual([
        { apiGroups: [''], resources: ['pods'], verbs: ['get', 'patch'] },
        { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['get', 'list', 'create', 'delete'] },
      ]);
    }
  });

  it('every binding names only the responder ServiceAccount in kubeshield-system', () => {
    for (const b of all.filter((d) => d.kind === 'RoleBinding')) {
      expect(b.subjects).toEqual([{ kind: 'ServiceAccount', name: 'kubeshield-responder', namespace: 'kubeshield-system' }]);
    }
  });
});
