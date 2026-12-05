import { describe, expect, it } from 'vitest';
import { factorShort, groupBySecond, lastSeen, listHeadline, numberWord, shortId } from '../../lib/format';
import { isDanger, stageSquares } from '../../lib/stages';
import { fixtures } from './fake-api';

describe('stage squares (section 9)', () => {
  it('kill-chain: all four present, in E D C X order, first two text, last two signal', () => {
    const m = stageSquares(['execution', 'credential_access', 'discovery', 'command_and_control']);
    expect(m.squares.map((s) => [s.letter, s.present, s.tone])).toEqual([
      ['E', true, 'text'],
      ['D', true, 'text'],
      ['C', true, 'signal'],
      ['X', true, 'signal'],
    ]);
    expect(m.label).toBe('Stages: execution, discovery, credential access, command and control');
    expect(m.others).toEqual([]);
  });

  it('absent stages are outlined; unknown stages become text after the squares', () => {
    const m = stageSquares(['execution', 'privilege_escalation', 'credential_access', 'command_and_control', 'privilege_escalation']);
    expect(m.squares.map((s) => s.present)).toEqual([true, false, true, true]);
    expect(m.others).toEqual(['privilege escalation']);
    expect(m.label).toBe('Stages: execution, credential access, command and control, privilege escalation');
    expect(stageSquares([]).label).toBe('No stages');
  });

  it('danger = credential access and later; spaces or underscores alike', () => {
    for (const s of ['credential_access', 'credential access', 'command and control', 'exfiltration']) expect(isDanger(s), s).toBe(true);
    for (const s of ['execution', 'discovery', 'persistence', 'privilege_escalation']) expect(isDanger(s), s).toBe(false);
  });
});

describe('list formats', () => {
  it('headline reflects the state', () => {
    expect(listHeadline(0, 5)).toBe('Quiet now. Five stories on file.');
    expect(listHeadline(0, 1)).toBe('Quiet now. One story on file.');
    expect(listHeadline(0, 42)).toBe('Quiet now. 42 stories on file.');
    expect(listHeadline(1, 5)).toBe('One incident needs attention.');
    expect(listHeadline(3, 5)).toBe('Three incidents need attention.');
    expect(numberWord(10)).toBe('Ten');
    expect(numberWord(11)).toBe('11');
  });

  it('ids and times', () => {
    expect(shortId('2052edc6-5a2e-4a6b-8e57-ed48abb7717e')).toBe('2052edc6');
    expect(lastSeen('2026-12-04T08:27:51.315Z')).toBe('12-04 08:27');
  });

  it('kill-chain breakdown words, as in the screenshot', () => {
    expect(fixtures.killChain.risk_factors.map(factorShort)).toEqual(['80 base', '+24 stages', '+10 forward', '+6 repeats', '-20 capped']);
  });

  it('kill-chain timeline grouped by second: five lines, :45 onwards danger', () => {
    const g = groupBySecond(fixtures.killChain.explanation.timeline);
    expect(g.map((x) => x.time)).toEqual(['08:27:36', '08:27:39', '08:27:45', '08:27:48', '08:27:51']);
    expect(g.map((x) => x.danger)).toEqual([false, false, true, true, true]);
    expect(g.map((x) => x.entries.map((e) => e.rule_id))).toEqual([['KS-RT-001'], ['KS-RT-012'], ['KS-RT-004'], ['KS-RT-006', 'KS-RT-002'], ['KS-RT-007', 'KS-RT-006']]);
  });
});
