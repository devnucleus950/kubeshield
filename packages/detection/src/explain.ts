// Fills a rule's reason template, e.g. "{proc_name} read {file_path} in {workload_name}".
//
// Values are UNTRUSTED: a command line comes from inside a possibly compromised
// container. Each value has control and invisible formatting characters removed
// (so it cannot fake new lines or reverse text direction) and is cut to 200
// characters. The template is filled in one pass, so a value that itself
// contains "{proc_name}" is printed as-is, never filled again.
import { isFieldName, type FieldValue, type Getter } from './fields.js';
import { LIMITS } from './schema.js';

const PLACEHOLDER = /\{([^{}]*)\}/g;
// Cc: control characters (newline, escape, ...). Cf: invisible formatting, such
// as the right-to-left override used to disguise file names.
const UNSAFE = /[\p{Cc}\p{Cf}]/gu;
const MISSING = 'unknown';

/** Placeholder names used in a template, in order. */
export function placeholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map((m) => m[1] ?? '');
}

/** Turns one field value into safe display text. */
export function safeValue(value: FieldValue | null): string {
  if (value === null) return MISSING;
  const text = Array.isArray(value) ? value.join(', ') : typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value);
  const clean = text.replace(UNSAFE, '');
  if (clean === '') return MISSING;
  const chars = [...clean]; // count characters, not UTF-16 units, so emoji are never split
  return chars.length > LIMITS.valueChars ? `${chars.slice(0, LIMITS.valueChars - 1).join('')}…` : clean;
}

/** Fills the template. Unknown placeholders cannot occur: the loader rejects them. */
export function fillReason(template: string, get: Getter): string {
  return template.replace(PLACEHOLDER, (_whole, name: string) => safeValue(isFieldName(name) ? get(name) : null));
}
