// The web app's copy of the response words must stay identical to the shared one.
import { describe, expect, it } from 'vitest';
import * as shared from '../../../../packages/shared/src/responses';
import * as web from '../../lib/response-types';

describe('response types', () => {
  it('kinds, statuses and audit events match packages/shared', () => {
    expect(web.RESPONSE_KINDS).toEqual(shared.RESPONSE_KINDS);
    expect(web.OPEN_STATUSES).toEqual(shared.OPEN_STATUSES);
    expect(web.TERMINAL_STATUSES).toEqual(shared.TERMINAL_STATUSES);
    expect(web.AUDIT_EVENTS).toEqual(shared.AUDIT_EVENTS);
  });

  it('a reason is 10 to 500 characters, counted as the database counts them', () => {
    expect(web.reasonOk('123456789')).toBe(false);
    expect(web.reasonOk('1234567890')).toBe(true);
    expect(web.reasonOk('   12345   ')).toBe(false);
    expect(web.reasonOk('x'.repeat(500))).toBe(true);
    expect(web.reasonOk('x'.repeat(501))).toBe(false);
    expect(web.reasonOk('\u{1F600}'.repeat(500))).toBe(true); // 1000 UTF-16 units, 500 characters
    expect(web.reasonOk(`1234567890${String.fromCharCode(0)}`)).toBe(false);
  });
});
