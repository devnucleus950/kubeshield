// Small, pure formatting helpers shared by the screens. All times are UTC.
import type { RiskFactor, TimelineEntry } from './schemas';
import { isDanger } from './stages';

export const shortId = (id: string) => id.slice(0, 8);

/** "12-04 08:27" */
export const lastSeen = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
/** "08:27:36" */
export const clock = (iso: string) => iso.slice(11, 19);
/** "2026-12-04" */
export const day = (iso: string) => iso.slice(0, 10);

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
/** "Five", or digits from 11 on. */
export const numberWord = (n: number) => (n >= 0 && n < WORDS.length ? WORDS[n]! : String(n));

export const capitalise = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The incidents page headline (section 9). */
export function listHeadline(open: number, total: number): string {
  if (open > 0) return `${numberWord(open)} ${open === 1 ? 'incident needs' : 'incidents need'} attention.`;
  return `Quiet now. ${numberWord(total)} ${total === 1 ? 'story' : 'stories'} on file.`;
}

/** Short mono words for one factor line: "80 base", "+24 stages", "-20 capped". */
export function factorShort(f: Pick<RiskFactor, 'key' | 'points'>): string {
  const signed = f.points >= 0 ? `+${f.points}` : String(f.points);
  switch (f.key) {
    case 'base':
      return `${f.points} base`;
    case 'stage_spread':
      return `${signed} stages`;
    case 'progression':
      return `${signed} forward`;
    case 'repeat':
      return `${signed} repeats`;
    case 'posture':
      return `${signed} posture`;
    case 'clamp':
      return `${signed} capped`;
  }
}

export interface SecondGroup {
  date: string;
  time: string; // HH:MM:SS
  entries: TimelineEntry[];
  danger: boolean;
}

/** Timeline entries that share a second become one group (the web app's grouping rule). */
export function groupBySecond(entries: readonly TimelineEntry[]): SecondGroup[] {
  const groups: SecondGroup[] = [];
  for (const e of entries) {
    const last = groups.at(-1);
    if (last && last.date === e.date && last.time === e.time) {
      last.entries.push(e);
      last.danger ||= isDanger(e.stage);
    } else {
      groups.push({ date: e.date, time: e.time, entries: [e], danger: isDanger(e.stage) });
    }
  }
  return groups;
}

/** "Shell started in a container", "Container contacted the Kubernetes API ×2" */
export const entryName = (e: Pick<TimelineEntry, 'rule_name' | 'count'>) => (e.count > 1 ? `${e.rule_name} ×${e.count}` : e.rule_name);
