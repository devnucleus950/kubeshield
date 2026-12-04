// npm run correlate:rebuild -- [--dry-run]       report what a rebuild would change (default)
// npm run correlate:rebuild -- --apply [--yes]   empty the incident tables and recompute them
//
// Connects as ks_correlator (CORRELATOR_DATABASE_URL): it can read the evidence and
// write only the Phase 3 tables. --apply takes the correlator's advisory lock and
// refuses to run while a correlator (or another rebuild) holds it.
// Exit codes: 0 done / no differences, 1 error or declined, 2 lock held, 3 differences found (dry run).
import { createInterface } from 'node:readline/promises';
import pg from 'pg';
import { pino } from 'pino';
import { loadConfigOrExit, rebuildConfigSchema } from '@kubeshield/shared';
import {
  AdvisoryLock,
  CORRELATOR_LOCK_ID,
  LOCK_HELD_MESSAGE,
  groupConfig,
  poolOptions,
  resolveFromRoot,
  ruleNamesReloader,
  scoringReloader,
} from '@kubeshield/correlator';
import { apply, differences, dryRun, formatReport, lockHeldElsewhere, type RebuildContext } from './rebuild.js';

const USAGE = 'usage: npm run correlate:rebuild -- [--dry-run | --apply [--yes]]';
const args = process.argv.slice(2);
const unknown = args.filter((a) => !['--dry-run', '--apply', '--yes'].includes(a));
if (unknown.length > 0 || (args.includes('--apply') && args.includes('--dry-run')) || (args.includes('--yes') && !args.includes('--apply'))) {
  console.error(USAGE);
  process.exit(1);
}
const mode = args.includes('--apply') ? 'apply' : 'dry-run';

const config = loadConfigOrExit(rebuildConfigSchema);
// Only warnings and errors from the shared file loaders; the report goes to stdout.
const logger = pino({ level: 'warn', base: { service: 'correlate-rebuild' } });

const scoring = scoringReloader(resolveFromRoot(config.SCORING_FILE), logger);
if (!(await scoring.check()) || !scoring.current) {
  console.error(`correlate:rebuild: ${config.SCORING_FILE} is not a valid scoring file; nothing done.`);
  process.exit(1);
}
const names = ruleNamesReloader({ rules: resolveFromRoot(config.RULES_FILE), suppressions: resolveFromRoot(config.SUPPRESSIONS_FILE) }, logger);
await names.check();

const ctx: RebuildContext = {
  config: groupConfig(config),
  scoring: scoring.current,
  ruleNames: names.current ?? new Map(),
  nowMs: Date.now(),
};
const pool = new pg.Pool(poolOptions(config.CORRELATOR_DATABASE_URL, 2));

async function main(): Promise<number> {
  if (mode === 'dry-run') {
    const running = await lockHeldElsewhere(pool, CORRELATOR_LOCK_ID);
    console.log(`correlate:rebuild DRY RUN (nothing is written). Correlator running: ${running ? 'yes' : 'no'}.`);
    const report = await dryRun(pool, ctx);
    console.log(formatReport(report));
    return differences(report) === 0 ? 0 : 3;
  }

  const lock = new AdvisoryLock(config.CORRELATOR_DATABASE_URL);
  if (!(await lock.acquire())) {
    console.error(`correlate:rebuild: refusing to apply: ${LOCK_HELD_MESSAGE}. Stop the correlator first.`);
    return 2;
  }
  try {
    const report = await dryRun(pool, ctx);
    console.log(formatReport(report));
    console.log(
      `\nAPPLY will delete all ${report.live.incidents + report.live.merged} incidents (with their links, trees and risk lines) ` +
        `and all ${report.live.outcomes} detection outcomes, then write ${report.rebuilt.incidents} incidents ` +
        `and ${report.rebuilt.outcomes} outcomes, in one transaction. Events and detections are not touched.`,
    );
    if (!args.includes('--yes')) {
      if (!process.stdin.isTTY) {
        console.error('correlate:rebuild: not confirmed. Run again with --apply --yes to go ahead.');
        return 1;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await rl.question('Type yes to rebuild: ');
      rl.close();
      if (answer.trim() !== 'yes') {
        console.error('correlate:rebuild: not confirmed; nothing changed.');
        return 1;
      }
    }
    const done = await apply(pool, ctx);
    console.log(
      `APPLIED: deleted ${done.deletedIncidents} incidents and ${done.deletedOutcomes} outcomes; ` +
        `wrote ${done.incidents} incidents over ${done.pods} pods and ${done.outcomes} outcomes` +
        (done.waiting > 0 ? ` (${done.waiting} detections left for the correlator: still waiting for enrichment)` : '') +
        '.',
    );
    return 0;
  } finally {
    await lock.release();
  }
}

let code = 1;
try {
  code = await main();
} catch (err) {
  const e = err as { name?: string; code?: string; message?: string };
  console.error(`correlate:rebuild failed: ${e.name ?? 'Error'}${e.code ? ` ${e.code}` : ''}${e.message ? `: ${e.message}` : ''}. Nothing was changed.`);
} finally {
  await pool.end().catch(() => undefined);
}
process.exit(code);
