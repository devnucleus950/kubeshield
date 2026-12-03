// `inspect replay [--since 1h] [--rule KS-RT-004] [--dry-run | --apply]`
// Shows what the current rules would change in the stored detections.
// --dry-run is the default and writes nothing. --apply refuses broken rule files.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { formatIssue, loadRuleFiles } from '@kubeshield/detection';
import { applyReplay, computeReplay, parseSince, type Change } from '../replay.js';
import { cut } from '../table.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export interface ReplayCommandOptions {
  rulesFile: string;
  suppressionsFile: string;
  protectedNamespaces: string[];
  since?: string;
  rule?: string;
  apply: boolean;
  json: boolean;
}

function describe(c: Change): string {
  const b = c.before;
  const a = c.after;
  const head = `${c.kind.padEnd(7)}  ${c.rule_id.padEnd(10)}  event ${c.event_id}`;
  if (c.kind === 'added') return `${head}  -> ${a!.score_final} ${a!.severity}${a!.suppressed ? ` (suppressed by ${a!.suppression_id})` : ''}  ${cut(a!.reason, 60)}`;
  if (c.kind === 'removed') return `${head}  was ${b!.score_final} ${b!.severity}`;
  const sup = (s: boolean, id: string | null) => (s ? ` suppressed by ${id}` : '');
  return `${head}  ${b!.score_final} ${b!.severity}${sup(b!.suppressed, b!.suppression_id)} -> ${a!.score_final} ${a!.severity}${sup(a!.suppressed, a!.suppression_id)}`;
}

export async function replay(pool: pg.Pool, opts: ReplayCommandOptions): Promise<boolean> {
  const resolve = (f: string) => path.resolve(REPO_ROOT, f);
  const loaded = await loadRuleFiles({ rules: resolve(opts.rulesFile), suppressions: resolve(opts.suppressionsFile) });
  if (!loaded.ok) {
    console.error(`The rule files are invalid, so ${opts.apply ? 'nothing was applied' : 'there is nothing to compare'}:`);
    for (const i of loaded.issues) console.error(`  ${formatIssue(i)}`);
    return false;
  }
  for (const w of loaded.warnings) console.error(`warning: ${w}`);

  const since = opts.since ? parseSince(opts.since) : undefined;
  const result = await computeReplay(pool, loaded.ruleSet, {
    since,
    rule: opts.rule,
    protectedNamespaces: new Set(opts.protectedNamespaces),
  });
  const count = (k: Change['kind']) => result.changes.filter((c) => c.kind === k).length;
  const summary = {
    mode: opts.apply ? 'apply' : 'dry-run',
    rules_hash: loaded.ruleSet.hash,
    since: since?.toISOString() ?? 'all stored events',
    rule: opts.rule ?? 'all rules',
    events_scanned: result.eventsScanned,
    added: count('added'),
    removed: count('removed'),
    changed: count('changed'),
    engine_errors: result.errors.length,
  };

  if (opts.apply && result.changes.length > 0) await applyReplay(pool, result.changes);

  if (opts.json) {
    console.log(JSON.stringify({ ...summary, changes: result.changes, errors: result.errors }, null, 2));
    return true;
  }
  console.log(
    `replay (${summary.mode}) with rules ${summary.rules_hash}: ${summary.events_scanned} events since ${summary.since}, ${summary.rule}`,
  );
  console.log(`  added ${summary.added}, removed ${summary.removed}, changed in score or suppression ${summary.changed}` +
    (result.errors.length ? `, engine errors ${result.errors.length}` : ''));
  if (result.changes.length > 0) {
    console.log(`\nfirst ${Math.min(20, result.changes.length)} of ${result.changes.length}:`);
    for (const c of result.changes.slice(0, 20)) console.log(`  ${describe(c)}`);
  }
  console.log(
    opts.apply
      ? `\napplied: detections updated in one transaction (events untouched)`
      : result.changes.length > 0
        ? `\nnothing written (dry run). Run again with --apply to write these changes.`
        : `\nnothing to change.`,
  );
  return true;
}
