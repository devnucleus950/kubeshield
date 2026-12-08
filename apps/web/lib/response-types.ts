// The words of the response workflow, safe for client components. A copy of
// packages/shared/src/responses.ts (the web app imports no workspace package); a test
// compares them. The database is what enforces the moves.

export const RESPONSE_KINDS = ['alert', 'isolate', 'undo'] as const;
export type ResponseKind = (typeof RESPONSE_KINDS)[number];

export const OPEN_STATUSES = ['planning', 'awaiting_approval', 'approved', 'executing'] as const;
export const TERMINAL_STATUSES = ['invalid', 'rejected', 'cancelled', 'expired', 'done', 'failed', 'simulated'] as const;
export const RESPONSE_STATUSES = [...OPEN_STATUSES, ...TERMINAL_STATUSES] as const;
export type ResponseStatus = (typeof RESPONSE_STATUSES)[number];

export const AUDIT_EVENTS = [
  'requested',
  'planned',
  'invalid',
  'cancelled',
  'approved',
  'rejected',
  'expired',
  'executing',
  'done',
  'failed',
  'simulated',
  'k8s_call',
] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

export const REASON_MIN = 10;
export const REASON_MAX = 500;

/** Counted the way the database counts: characters, not UTF-16 units. */
export const characters = (s: string) => [...s].length;

export function reasonOk(reason: string): boolean {
  return characters(reason.trim()) >= REASON_MIN && characters(reason) <= REASON_MAX && !reason.includes('\u0000');
}

export const KIND_LABEL: Record<ResponseKind, string> = { alert: 'Alert', isolate: 'Isolate pod', undo: 'Undo isolation' };
export const STATUS_LABEL: Record<ResponseStatus, string> = {
  planning: 'planning',
  awaiting_approval: 'awaiting approval',
  approved: 'approved',
  executing: 'executing',
  invalid: 'invalid',
  rejected: 'rejected',
  cancelled: 'cancelled',
  expired: 'expired',
  done: 'done',
  failed: 'failed',
  simulated: 'simulated',
};

/** While true, an open request page keeps refreshing. */
export const isMoving = (s: ResponseStatus) => s === 'planning' || s === 'approved' || s === 'executing';
