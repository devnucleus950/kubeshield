// `npm run inspect -- <command> [options]`: plain tables of what KubeShield stored.
// Add --json to any command for machine-readable output.
import { parseArgs } from 'node:util';
import pg from 'pg';
import { inspectConfigSchema, loadConfigOrExit } from '@kubeshield/shared';
import { workloads } from './commands/workloads.js';

const USAGE = `Usage: npm run inspect -- <command> [options]

Commands:
  workloads    pods the k8s watcher knows: owner, node, privileged, containers, live or deleted
               options: --namespace <ns>  --deleted (include deleted pods)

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

const { values } = (() => {
  try {
    return parseArgs({
      args: rest,
      options: {
        namespace: { type: 'string' },
        deleted: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    return fail((err as Error).message);
  }
})();

const config = loadConfigOrExit(inspectConfigSchema);
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 1 });
try {
  switch (command) {
    case 'workloads':
      await workloads(pool, { namespace: values.namespace, deleted: values.deleted, json: values.json });
      break;
    default:
      fail(`unknown command "${command}"`);
  }
} finally {
  await pool.end();
}
