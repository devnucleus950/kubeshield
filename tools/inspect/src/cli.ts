// `npm run inspect -- <command> [options]`: plain tables of what KubeShield stored.
// Add --json to any command for machine-readable output.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { inspectConfigSchema, loadConfigOrExit } from '@kubeshield/shared';
import { detections } from './commands/detections.js';
import { events } from './commands/events.js';
import { explain } from './commands/explain.js';
import { incident, incidents, tree } from './commands/incidents.js';
import { replay } from './commands/replay.js';
import { workloads } from './commands/workloads.js';

const USAGE = `Usage: npm run inspect -- <command> [options]

Commands:
  events              latest events: time, rule, namespace/pod, workload, enrichment status
                      options: --limit <n> (20)  --namespace <ns>  --pod <name>  --status missing|enriched|not_applicable
  detections          latest detections: time, score, severity, rule, stage, workload, reason
                      options: --limit <n> (20)  --min-score <n>  --stage <stage>  --rule <id>
                               --suppressed (only suppressed ones)  --full (whole reason)
  workloads           pods the k8s watcher knows: owner, node, privileged, containers, live or deleted
                      options: --namespace <ns>  --deleted (include deleted pods)
  explain <event_id>  one event in full, its workload, every detection with its score breakdown
  replay              what the CURRENT rules would change in stored detections
                      options: --since 30m|1h|7d  --rule <id>  --dry-run (default)  --apply
  incidents           correlated incidents, latest activity first: id, status, score, band, pod, stages
                      options: --open  --min-score <n>  --limit <n> (50)
                               --errors (detections the correlator gave up on: skipped_error)
  incident <id>       one incident: title, summary, risk lines that add up, timeline, process tree
                      (<id> may be a prefix of at least 6 characters)
  tree <id>           just the process tree of one incident

Every command accepts --json.`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);
if (!command || command === '--help' || command === 'help') {
  console.log(USAGE);
  process.exit(command ? 0 : 2);
}

const { values, positionals } = (() => {
  try {
    return parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        limit: { type: 'string' },
        namespace: { type: 'string' },
        pod: { type: 'string' },
        status: { type: 'string' },
        'min-score': { type: 'string' },
        stage: { type: 'string' },
        rule: { type: 'string' },
        suppressed: { type: 'boolean', default: false },
        full: { type: 'boolean', default: false },
        deleted: { type: 'boolean', default: false },
        since: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        open: { type: 'boolean', default: false },
        errors: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    return fail((err as Error).message);
  }
})();

function intOption(name: string, value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) fail(`--${name} must be a whole number from 0 to 100000`);
  return n;
}

const STATUSES = ['enriched', 'missing', 'not_applicable'];
if (values.status && !STATUSES.includes(values.status)) fail(`--status must be one of ${STATUSES.join(', ')}`);
if (values.apply && values['dry-run']) fail('choose --dry-run or --apply, not both');
const TAKES_ID = ['explain', 'incident', 'tree'];
if (positionals.length > (TAKES_ID.includes(command) ? 1 : 0)) fail(`unexpected argument "${positionals.at(-1)}"`);

const config = loadConfigOrExit(inspectConfigSchema);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 2 });
let ok = true;
try {
  switch (command) {
    case 'events':
      await events(pool, { limit: intOption('limit', values.limit, 20)!, namespace: values.namespace, pod: values.pod, status: values.status, json: values.json });
      break;
    case 'detections':
      await detections(pool, {
        limit: intOption('limit', values.limit, 20)!,
        minScore: intOption('min-score', values['min-score']),
        stage: values.stage,
        rule: values.rule,
        suppressed: values.suppressed,
        full: values.full,
        json: values.json,
      });
      break;
    case 'workloads':
      await workloads(pool, { namespace: values.namespace, deleted: values.deleted, json: values.json });
      break;
    case 'explain':
      if (!positionals[0]) fail('explain needs an event ID');
      ok = await explain(pool, positionals[0], values.json);
      break;
    case 'replay':
      ok = await replay(pool, {
        rulesFile: config.RULES_FILE,
        suppressionsFile: config.SUPPRESSIONS_FILE,
        protectedNamespaces: config.PROTECTED_NAMESPACES,
        since: values.since,
        rule: values.rule,
        apply: values.apply,
        json: values.json,
      });
      break;
    case 'incidents':
      await incidents(pool, {
        open: values.open,
        minScore: intOption('min-score', values['min-score']),
        limit: intOption('limit', values.limit, 50)!,
        errors: values.errors,
        json: values.json,
      });
      break;
    case 'incident':
      if (!positionals[0]) fail('incident needs an incident id (or a prefix of at least 6 characters)');
      ok = await incident(pool, positionals[0], values.json);
      break;
    case 'tree':
      if (!positionals[0]) fail('tree needs an incident id (or a prefix of at least 6 characters)');
      ok = await tree(pool, positionals[0], values.json);
      break;
    default:
      fail(`unknown command "${command}"`);
  }
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  ok = false;
} finally {
  await pool.end();
}
process.exit(ok ? 0 : 1);
