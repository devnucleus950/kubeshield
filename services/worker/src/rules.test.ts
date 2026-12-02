// Hot reload of the rule files (step 5): a valid edit is applied without a
// restart, a broken edit is logged and ignored, and the old rules keep working.
import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_ROOT, resolveFromRoot, RuleWatcher } from './rules.js';

const logs: Record<string, unknown>[] = [];
const logger = pino({ level: 'info' }, { write: (line: string) => void logs.push(JSON.parse(line)) });
const watchers: RuleWatcher[] = [];

async function setup(pollMs = 50) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ks-hot-'));
  const rulesFile = path.join(dir, 'detections.yaml');
  const suppressionsFile = path.join(dir, 'suppressions.yaml');
  await copyFile(path.join(REPO_ROOT, 'rules/detections.yaml'), rulesFile);
  await copyFile(path.join(REPO_ROOT, 'rules/suppressions.yaml'), suppressionsFile);
  const w = new RuleWatcher({ rulesFile, suppressionsFile, pollMs, logger });
  watchers.push(w);
  return { w, rulesFile };
}

const baseScore = (w: RuleWatcher, id: string) => w.current()?.rules.find((r) => r.id === id)?.baseScore;

async function waitFor(check: () => boolean, what: string, ms = 10_000): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return Date.now() - start;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  logs.length = 0;
});

describe('RuleWatcher', () => {
  it('resolves relative rule paths from the repository root', () => {
    expect(resolveFromRoot('rules/detections.yaml')).toBe(path.join(REPO_ROOT, 'rules/detections.yaml'));
    expect(resolveFromRoot('/etc/x.yaml')).toBe('/etc/x.yaml');
  });

  it('loads the real rules at start and logs the count and a short hash', async () => {
    const { w } = await setup();
    await w.start();
    expect(w.current()?.rules).toHaveLength(20);
    expect(logs.find((l) => l.msg === 'rules loaded')).toMatchObject({ rules: 20, suppressions: 0, hash: expect.stringMatching(/^[0-9a-f]{12}$/) });
  });

  it('applies a valid edit without a restart, ignores a broken one, then picks up the fix', async () => {
    const { w, rulesFile } = await setup();
    await w.start();
    const original = await readFile(rulesFile, 'utf8');
    expect(baseScore(w, 'KS-RT-004')).toBe(70);

    // 1. A valid edit: the score changes, without any restart.
    await writeFile(rulesFile, original.replace('base_score: 70', 'base_score: 75'));
    const ms = await waitFor(() => baseScore(w, 'KS-RT-004') === 75, 'edit applied');
    expect(ms).toBeLessThan(10_000);
    const goodHash = w.current()!.hash;

    // 2. A broken edit (unknown field): logged with the rule and field, old rules kept.
    await writeFile(rulesFile, original.replace('base_score: 70', 'base_score: 75').replace('field: file_path, op: in_glob', 'field: fle_path, op: in_glob'));
    await waitFor(() => logs.some((l) => l.level === 50), 'error logged');
    const error = logs.find((l) => l.level === 50)!;
    expect(error.msg).toBe('rule files are invalid; keeping the previous rules');
    expect(error.issues).toEqual([`${rulesFile}: KS-RT-004: when.all[0].field: unknown field "fle_path"`]);
    expect(w.current()!.hash).toBe(goodHash);
    expect(baseScore(w, 'KS-RT-004')).toBe(75);

    // 3. The fix is picked up.
    await writeFile(rulesFile, original);
    await waitFor(() => baseScore(w, 'KS-RT-004') === 70, 'fix applied');
  });

  it('starts with no rules (and says so) when the files are broken from the beginning', async () => {
    const { w, rulesFile } = await setup();
    await writeFile(rulesFile, 'version: 1\nrules: [');
    await w.start();
    expect(w.current()).toBeNull();
    expect(logs.find((l) => l.level === 50)?.msg).toMatch(/no rules are active/);
  });
});
