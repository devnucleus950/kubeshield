// The fixed allowlist of fields a rule may test or print (section 9.2).
// Anything not listed here makes a rule file invalid.
import type { EventEnrichment, NormalizedEvent } from '@kubeshield/shared';

export type FieldType = 'string' | 'number' | 'boolean' | 'list';

export const FIELD_TYPES = {
  // normalized event columns
  rule: 'string',
  priority: 'string',
  priority_rank: 'number',
  output: 'string',
  tags: 'list',
  hostname: 'string',
  namespace: 'string',
  pod: 'string',
  container_id: 'string',
  container_name: 'string',
  image: 'string',
  proc_name: 'string',
  proc_cmdline: 'string',
  proc_pid: 'number',
  proc_ppid: 'number',
  user_name: 'string',
  file_path: 'string',
  remote_ip: 'string',
  remote_port: 'number',
  // enrichment columns
  origin: 'string',
  pod_uid: 'string',
  workload_kind: 'string',
  workload_name: 'string',
  service_account: 'string',
  node_name: 'string',
  workload_privileged: 'boolean',
  enrichment_status: 'string',
  // computed: true when the event's namespace is in PROTECTED_NAMESPACES
  namespace_protected: 'boolean',
} as const satisfies Record<string, FieldType>;

export type FieldName = keyof typeof FIELD_TYPES;
export type FieldValue = string | number | boolean | readonly string[];
export type Getter = (field: FieldName) => FieldValue | null;

/** What the engine evaluates: a stored event plus whatever enrichment it has. */
export type EventInput = Partial<NormalizedEvent & EventEnrichment>;

export function isFieldName(name: string): name is FieldName {
  return Object.hasOwn(FIELD_TYPES, name);
}

/**
 * Reads allowlisted fields from an event. Anything missing, null or of an
 * unexpected shape comes back as null, which never matches a positive condition.
 */
export function makeGetter(event: EventInput, protectedNamespaces: ReadonlySet<string>): Getter {
  const record = event as Record<string, unknown>;
  return (field) => {
    if (field === 'namespace_protected') {
      return typeof event.namespace === 'string' && protectedNamespaces.has(event.namespace);
    }
    const v = record[field];
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as string[];
    return null;
  };
}
