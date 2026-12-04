// Untrusted text (command lines, paths, host and pod names, rule reasons that
// quote them) goes through here before it enters an explanation. The result is
// plain text: not HTML, not markdown; consumers must render it as text.
//
// - ANSI/VT escape sequences (CSI, OSC, single-character ESC) are removed.
// - Newlines, tabs and other line breaks become a single space.
// - Every other control character (C0, DEL, C1) is removed.
// - Unicode bidirectional controls (which can make text read backwards) and
//   zero-width characters are removed.
// - Each field is capped (default 200 characters) and ends with an ellipsis if cut.
// Nothing is interpreted: "{{7*7}}" and "${x}" come out exactly as they went in.

export const FIELD_MAX = 200;
export const SUMMARY_MAX = 800;
const ELLIPSIS = '\u2026';

/* eslint-disable no-control-regex */
const ANSI_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g; // ESC [ ... final byte, or the 8-bit CSI
const ANSI_OSC = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g; // ESC ] ... BEL or ST
const ANSI_OTHER = /\u001b[@-Z\\-_]?/g; // any other ESC (and a lone ESC)
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g; // bidi controls and zero-width
/* eslint-enable no-control-regex */

/** Cuts to `max` characters (code points, so emoji and accents are never split). */
export function cap(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, Math.max(0, max - 1)).join('') + ELLIPSIS;
}

export function sanitize(value: unknown, max = FIELD_MAX): string {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (s.length > max * 64) s = s.slice(0, max * 64); // bound the work on huge input before the regexes
  s = s
    .replace(ANSI_CSI, '')
    .replace(ANSI_OSC, '')
    .replace(ANSI_OTHER, '')
    .replace(LINE_BREAKS, ' ')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  return cap(s, max);
}
