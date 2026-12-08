// Pure wording for the response screens. All times are UTC.
import type { AuditEvent, ResponseStatus } from './response-types';

/**
 * Text people or the cluster wrote, shown as it is: characters that would be invisible or
 * reorder the line (control, zero-width, bidirectional) appear as [U+XXXX].
 */
export function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' || c === '\t' ? c : `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`));
}

/** "12-08 14:02:11" */
export const stamp = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 19)}`;

export function expiresIn(expiresAt: string, now: number): string {
  const seconds = Math.floor((Date.parse(expiresAt) - now) / 1000);
  if (seconds <= 0) return 'now';
  if (seconds < 60) return 'under 1 min';
  return `${Math.floor(seconds / 60)} min`;
}

export function bannerText(state: 'on' | 'off' | 'offline', lastSeen: string | null): string {
  if (state === 'on') return 'Responder online, execution on.';
  if (state === 'off') return 'Responder online, execution off: approved isolations are simulated.';
  return lastSeen ? `Responder offline since ${lastSeen.slice(11, 16)} UTC: requests will wait.` : 'Responder offline: requests will wait.';
}

export type BadgeTone = 'moving' | 'done' | 'bad' | 'ended';

export function badgeTone(status: ResponseStatus): BadgeTone {
  if (status === 'planning' || status === 'awaiting_approval' || status === 'approved' || status === 'executing') return 'moving';
  if (status === 'done') return 'done';
  if (status === 'invalid' || status === 'failed') return 'bad';
  return 'ended';
}

const word = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

/** One line saying what an audit row records. */
export function auditDetail(event: AuditEvent, d: Record<string, unknown>): string {
  if (event === 'k8s_call') {
    const target = word(d.name) ? `${word(d.namespace)}/${word(d.name)}` : word(d.namespace);
    const status = d.status === null ? 'no answer' : word(d.status);
    return visible(`${word(d.verb)} ${word(d.resource)} ${target}${d.dry_run ? ' (dry run)' : ''} → ${status} ${word(d.message)}`.trim());
  }
  if (event === 'requested') return visible(`${word(d.kind)} ${word(d.namespace)}/${word(d.pod)}`);
  if (event === 'approved' || event === 'rejected') return d.note ? visible(`note: ${word(d.note)}`) : '';
  return visible([word(d.code), word(d.message)].filter(Boolean).join(': '));
}
