// @vitest-environment jsdom
// The response screens' parts: what the browser sends, when Approve becomes active, and that
// text people wrote is only ever text (rule 13).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionActions } from '../../components/DecisionActions';
import { IncidentResponses } from '../../components/IncidentResponses';
import { PlanView } from '../../components/PlanView';
import { RequestTrail } from '../../components/RequestTrail';
import { RespondPanel } from '../../components/RespondPanel';
import { ResponderBanner } from '../../components/ResponderBanner';
import { auditDetail, badgeTone, expiresIn, visible } from '../../lib/response-format';
import { RESPONSE_STATUSES } from '../../lib/response-types';
import type { AuditRow, RequestDetail } from '../../lib/responses';

const router = { push: vi.fn(), refresh: vi.fn(), replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const sent: { url: string; body: unknown }[] = [];
let reply: { status: number; body: unknown } = { status: 201, body: { id: 'new-id' } };
beforeEach(() => {
  sent.length = 0;
  reply = { status: 201, body: { id: 'new-id' } };
  router.push.mockClear();
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Built from code points, so the source stays plain ASCII.
const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const ESC = String.fromCharCode(27);
const HOSTILE = `<script>alert(1)</script> <img src=x onerror=alert(2)> ${ESC}[2J ${RLO}txt.exe${ZWSP} {{7*7}}`;

describe('RespondPanel', () => {
  it('sends only the incident id, the action and the reason, and opens the new request', async () => {
    render(<RespondPanel incidentId="inc-1" target="payments/payments-abc" />);
    fireEvent.click(screen.getByRole('button', { name: 'Respond' }));
    expect(screen.getByText('payments/payments-abc')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/terminate/i);
    const send = screen.getByRole('button', { name: 'Send request' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'too short' } });
    expect(send.disabled).toBe(true);
    expect(document.body.textContent).toContain('9 / 500 (at least 10)');
    fireEvent.click(screen.getByRole('radio', { name: /Isolate pod/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'credential theft in progress' } });
    fireEvent.click(send);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/app/responses/new-id'));
    expect(sent).toEqual([{ url: '/api/responses', body: { incidentId: 'inc-1', kind: 'isolate', reason: 'credential theft in progress' } }]);
  });

  it('shows the server\'s refusal', async () => {
    reply = { status: 409, body: { error: { message: 'An isolation of this pod is already being handled' } } };
    render(<RespondPanel incidentId="inc-1" target={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Respond' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'credential theft in progress' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await screen.findByText('An isolation of this pod is already being handled');
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe('approving', () => {
  const all = { approve: true, reject: true, cancel: false, undo: false };

  it('an isolation: Confirm stays inactive until the pod name is typed exactly', async () => {
    reply = { status: 200, body: { ok: true } };
    render(<DecisionActions requestId="r1" pod="payments-abc" needsName allowed={all} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(sent).toEqual([]);
    const confirm = screen.getByRole('button', { name: 'Confirm approval' }) as HTMLButtonElement;
    const input = screen.getByRole('textbox');
    for (const typed of ['', 'payments-ab', 'payments-abc ', 'PAYMENTS-ABC']) {
      fireEvent.change(input, { target: { value: typed } });
      expect(confirm.disabled, JSON.stringify(typed)).toBe(true);
    }
    fireEvent.change(input, { target: { value: 'payments-abc' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(sent).toEqual([{ url: '/api/responses/r1/approve', body: { confirm: 'payments-abc' } }]));
  });

  it('an alert is approved at once', async () => {
    render(<DecisionActions requestId="r2" pod="p" needsName={false} allowed={all} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent).toEqual([{ url: '/api/responses/r2/approve', body: {} }]));
  });

  it('rejecting needs a note; undo needs a reason; only allowed buttons exist', () => {
    render(<DecisionActions requestId="r3" pod="p" needsName allowed={{ approve: false, reject: true, cancel: false, undo: true }} />);
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect((screen.getByRole('button', { name: 'Confirm rejection' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Request undo' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'investigation finished' } });
    expect((screen.getByRole('button', { name: 'Send undo request' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('text is text (rule 13)', () => {
  const request: RequestDetail = {
    id: 'r', kind: 'isolate', status: 'invalid', undo_of: null, incident_id: 'i', target_namespace: 'payments', target_pod: 'p',
    requested_by: 'u', requested_by_email: 'a@example.com', requested_at: '2026-12-08T10:00:00.000Z', decided_by_email: null, decided_at: null, finished_at: null, expires_at: null,
    reason: HOSTILE, plan: { steps: [HOSTILE], objects: [{ title: 'x', body: { a: '<b>' } }] },
    dry_run: { passed: false, calls: [{ verb: 'create', resource: 'networkpolicies', name: 'n', ok: false, status: 403, message: HOSTILE }] },
    plan_error: { code: 'dry_run_refused', message: HOSTILE }, decision_note: HOSTILE, result: null, live_undo: null,
  };

  it('plan, dry run and trail render markup as characters and show invisible ones', () => {
    const trail: AuditRow[] = [{ id: '1', request_id: 'r', at: request.requested_at, actor_kind: 'user', actor_email: 'b@example.com', event: 'rejected', from_status: 'awaiting_approval', to_status: 'rejected', detail: { note: HOSTILE } }];
    render(
      <>
        <PlanView request={request} />
        <RequestTrail rows={trail} />
      </>,
    );
    expect(document.querySelector('script, img, b')).toBeNull();
    const text = document.body.textContent!;
    expect(text).toContain('<script>alert(1)</script>');
    expect(text).toContain('[U+202E]txt.exe[U+200B]');
    expect(text).toContain('[U+001B][2J');
    expect(text).not.toContain(RLO);
    expect(text).not.toContain(ESC);
  });

  it('visible() keeps ordinary text and line breaks', () => {
    expect(visible('line one\nline two, café')).toBe('line one\nline two, café');
  });
});

describe('small words', () => {
  it('badge tones: signal only for invalid and failed', () => {
    expect(Object.fromEntries(RESPONSE_STATUSES.map((s) => [s, badgeTone(s)]))).toEqual({
      planning: 'moving', awaiting_approval: 'moving', approved: 'moving', executing: 'moving', done: 'done',
      invalid: 'bad', failed: 'bad', rejected: 'ended', cancelled: 'ended', expired: 'ended', simulated: 'ended',
    });
  });

  it('the three responder states', () => {
    const text = (state: 'on' | 'off' | 'offline', lastSeen: string | null) => {
      render(<ResponderBanner state={state} lastSeen={lastSeen} />);
      const t = screen.getByTestId('responder-banner').textContent;
      cleanup();
      return t;
    };
    expect(text('on', '2026-12-08T14:02:09.000Z')).toBe('Responder online, execution on.');
    expect(text('off', '2026-12-08T14:02:09.000Z')).toBe('Responder online, execution off: approved isolations are simulated.');
    expect(text('offline', '2026-12-08T14:02:09.000Z')).toBe('Responder offline since 14:02 UTC: requests will wait.');
    expect(text('offline', null)).toBe('Responder offline: requests will wait.');
  });

  it('expiry and audit lines', () => {
    const now = Date.parse('2026-12-08T10:00:00Z');
    expect(expiresIn('2026-12-08T10:29:30Z', now)).toBe('29 min');
    expect(expiresIn('2026-12-08T10:00:30Z', now)).toBe('under 1 min');
    expect(expiresIn('2026-12-08T09:59:00Z', now)).toBe('now');
    expect(auditDetail('k8s_call', { verb: 'patch', resource: 'pods', namespace: 'payments', name: 'p', dry_run: true, status: 200, message: 'ok' })).toBe(
      'patch pods payments/p (dry run) → 200 ok',
    );
    expect(auditDetail('k8s_call', { verb: 'list', resource: 'networkpolicies', namespace: 'payments', name: '', dry_run: false, status: null, message: 'x' })).toBe(
      'list networkpolicies payments → no answer x',
    );
    expect(auditDetail('invalid', { code: 'pod_not_found', message: 'The pod no longer exists' })).toBe('pod_not_found: The pod no longer exists');
  });

  it('the incident\'s acknowledgement line', () => {
    render(<IncidentResponses data={{ items: [], acknowledged: { request_id: 'r', by: 'ana@example.com', approved_by: 'ada@example.com', at: '2026-12-08T10:11:12.000Z' } }} />);
    expect(screen.getByTestId('acknowledged').textContent).toBe('Acknowledged by ana@example.com, approved by ada@example.com · 12-08 10:11:12 UTC');
  });
});
