import { describe, expect, it } from 'vitest';
import { duration, explainIncident, headline, HEADLINES, utcDate, utcTime, WHAT_TO_CHECK, WHY_IT_MATTERS, type ExplainInput } from './explain.js';
import { groupPod } from './group.js';
import { sanitize } from './sanitize.js';
import { scoreIncident } from './score.js';
import { fixtureDetections, fixtureIncidents, fixtureRuleNames, loadFixture, realScoring } from './testing.js';

const scoring = realScoring();

describe('snapshots: one explanation per scenario', () => {
  it('kill-chain', () => {
    const incidents = fixtureIncidents(loadFixture('kill-chain'));
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.explanation).toMatchSnapshot();
  });

  it('two-pods (both incidents; the privileged pod has two posture findings)', () => {
    const f = loadFixture('two-pods');
    const b = f.pods.find((p) => p.privileged)!;
    const posture = ['KS-CFG-001', 'KS-CFG-008'].map((ruleId, i) => ({
      detectionId: `ffffffff-0000-4000-8000-00000000000${i}`, ruleId, stage: 'privilege_escalation', score: 80, kind: 'posture' as const,
      suppressed: false, reason: '', eventId: `p${i}`, eventTimeMs: Date.parse(f.start) - 3_600_000, podUid: b.pod_uid,
    }));
    const incidents = fixtureIncidents(f, posture);
    expect(incidents).toHaveLength(2);
    expect(incidents.map((i) => i.explanation)).toMatchSnapshot();
    // Posture (+10) is not among the top two factors here, but it is a line of the breakdown.
    expect(incidents[1]!.risk.factors.find((x) => x.key === 'posture')).toMatchObject({ points: 10 });
    expect(incidents[0]!.risk.factors.find((x) => x.key === 'posture')).toBeUndefined();
  });

  it('pid-reuse', () => {
    expect(fixtureIncidents(loadFixture('pid-reuse'))[0]!.explanation).toMatchSnapshot();
  });

  it('late-bridge: the two separate incidents (the second follows the first), then the merged one', () => {
    const f = loadFixture('late-bridge');
    const bursts = { ...f, detections: f.detections.filter((d) => f.events.find((e) => e.event_id === d.event_id)!.part === 'bursts') };
    const separate = fixtureIncidents(bursts);
    expect(separate).toHaveLength(2);
    expect(separate[1]!.explanation.summary).toContain('follows an earlier incident');
    expect(separate.map((i) => i.explanation)).toMatchSnapshot();
    const merged = fixtureIncidents(f);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.explanation).toMatchSnapshot();
  });

  it('benign-noise produces no incident, so no explanation', () => {
    expect(fixtureIncidents(loadFixture('benign-noise'))).toHaveLength(0);
  });

  it('kill-chain reads as the brief asks: title, counts, stages in order, score and top two factors, hedged', () => {
    const e = fixtureIncidents(loadFixture('kill-chain'))[0]!.explanation;
    expect(e.title).toBe('Critical incident on payments/payments-7d9f-xk2lp: possible credential theft with outbound command-and-control traffic');
    expect(e.summary).toContain('produced 9 detections across 4 attack stages between 14:02:11 and 14:02:26 UTC on 2026-01-15 (15 s)');
    expect(e.summary).toContain('Activity moved from execution through discovery and credential access to command and control, which is consistent with an attack in progress.');
    expect(e.summary).toContain('Risk score 100 (critical): highest detection 80 and 3 further stages (+24).');
    expect(e.summary).not.toMatch(/the attacker/i);
    expect(e.timeline.map((t) => [t.rule_id, t.count])).toEqual([
      ['KS-RT-001', 1], ['KS-RT-012', 2], ['KS-RT-004', 1], ['KS-RT-002', 1], ['KS-RT-006', 1], ['KS-RT-002', 1], ['KS-RT-006', 1], ['KS-RT-007', 1],
    ]);
    expect(e.limits[0]).toMatch(/only the processes behind this incident/);
  });
});

describe('tables', () => {
  it.each(HEADLINES.map((h) => [h.text, h.all] as const))('headline "%s" is chosen for %j', (text, all) => {
    // Earlier rows win, so test each row with exactly its own stages.
    const earlier = HEADLINES.slice(0, HEADLINES.findIndex((h) => h.text === text));
    const shadowed = earlier.some((h) => h.all.every((s) => all.includes(s)));
    expect(shadowed, 'row can never be reached').toBe(false);
    expect(headline(all, 3)).toBe(text);
  });

  it('fallback headline names the detection count', () => {
    expect(headline(['impact'], 1)).toBe('suspicious activity (1 detection)');
    expect(headline([], 5)).toBe('suspicious activity (5 detections)');
  });

  it('every stage in stage_order has a why-it-matters line and something to check', () => {
    for (const s of scoring.stage_order) {
      expect(WHY_IT_MATTERS[s], s).toBeTruthy();
      expect(WHAT_TO_CHECK[s]?.length, s).toBeGreaterThan(0);
    }
  });

  it('what_to_check suggests only read-only steps (no command that changes the cluster)', () => {
    const all = Object.values(WHAT_TO_CHECK).flat().join(' ');
    expect(all).not.toMatch(/\b(delete|kill|isolate|terminate|scale|apply|patch|cordon|drain|restart|exec)\b/i);
  });
});

describe('formats', () => {
  it('UTC times, dates and durations', () => {
    const t = Date.parse('2026-01-15T14:02:11.987Z');
    expect(utcTime(t)).toBe('14:02:11');
    expect(utcDate(t)).toBe('2026-01-15');
    expect([0, 999, 45_000, 269_000, 3_600_000 + 5 * 60_000, 3 * 86_400_000 + 4 * 3_600_000].map(duration)).toEqual([
      '0 s', '0 s', '45 s', '4 min 29 s', '1 h 5 min', '3 d 4 h',
    ]);
  });
});

describe('hostile input is neutralised', () => {
  const hostile: Record<string, string> = {
    ansi: '\u001b[31mred\u001b[0m \u001b]0;title\u0007done \u001b[2J',
    newline: 'line one\nline two\r\n\tline three',
    rtl: 'invoice\u202egpj.exe and \u2066isolate\u2069 and z\u200bw',
    long: 'A'.repeat(10_000),
    script: '<script>alert(1)</script>',
    template: '{{7*7}} ${process.env.SECRET} #{x}',
    markdown: '[click me](http://203.0.113.9/steal) **bold** `code`',
    controls: 'nul\u0000bel\u0007del\u007fc1\u0085\u009bend',
  };

  it.each(Object.entries(hostile))('sanitize: %s', (_name, text) => {
    const out = sanitize(text);
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/);
    expect(Array.from(out).length).toBeLessThanOrEqual(200);
  });

  it('sanitize keeps the visible text literally', () => {
    expect(sanitize(hostile.ansi)).toBe('red done');
    expect(sanitize(hostile.newline)).toBe('line one line two line three');
    expect(sanitize(hostile.rtl)).toBe('invoicegpj.exe and isolate and zw');
    expect(sanitize(hostile.script)).toBe('<script>alert(1)</script>'); // plain text; consumers must not render HTML
    expect(sanitize(hostile.template)).toBe('{{7*7}} ${process.env.SECRET} #{x}');
    expect(sanitize(hostile.markdown)).toBe('[click me](http://203.0.113.9/steal) **bold** `code`');
    expect(sanitize(hostile.long)).toBe('A'.repeat(199) + '\u2026');
    expect(sanitize('caf\u00e9 \u{1F600}'.repeat(60), 10)).toBe('caf\u00e9 \u{1F600}caf\u2026'); // never splits a character
  });

  it('an explanation built from hostile names, reasons and command lines stays safe, bounded and literal', () => {
    const f = loadFixture('kill-chain');
    const evil = Object.values(hostile).join(' | ');
    const ds = fixtureDetections(f).map((d) => ({ ...d, reason: `${hostile.template} ${evil} ${d.reason}` }));
    const session = groupPod(ds, { quietMs: 900_000, minOpenScore: 25, maxDetections: 5000 })[0]!;
    const input: ExplainInput = {
      namespace: `pay\u001b[31mments\n`, podName: `api-\u202e{{7*7}}${'x'.repeat(500)}`, workloadKind: 'Deployment', workloadName: '<b>api</b>',
      detections: session.linked, ruleNames: new Map([...fixtureRuleNames(f)].map(([k, v]) => [k, `${v}\u0007\n{{x}}`])),
      risk: scoreIncident({ detections: session.linked, postureRuleIds: [] }, scoring), stageOrder: scoring.stage_order,
      firstMs: session.firstMs, lastMs: session.lastMs, droppedCount: 0, maxDetections: 5000, treeTruncated: false, treeMaxNodes: 500,
      eventsWithoutProcess: 0, previousGapMs: null,
    };
    const e = explainIncident(input);
    const strings = [e.title, e.summary, ...e.timeline.flatMap((t) => Object.values(t).map(String)), ...e.why_it_matters, ...e.what_to_check, ...e.limits];
    for (const s of strings) {
      // eslint-disable-next-line no-control-regex
      expect(s).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
      expect(Array.from(s).length).toBeLessThanOrEqual(800);
    }
    for (const t of e.timeline) expect(Array.from(t.fact).length).toBeLessThanOrEqual(200);
    expect(Array.from(e.title).length).toBeLessThanOrEqual(200);
    expect(e.title).toContain('{{7*7}}'); // literal, not 49
    expect(e.title).not.toContain('49');
    expect(e.timeline[0]!.fact).toContain('{{7*7}} ${process.env.SECRET}');
    expect(e.timeline[0]!.rule_name).toContain('{{x}}');
  });
});

describe('determinism', () => {
  it('the same input twice gives identical strings', () => {
    const a = fixtureIncidents(loadFixture('late-bridge'));
    const b = fixtureIncidents(loadFixture('late-bridge'));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
