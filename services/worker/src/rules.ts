// Hot reload of the rule and suppression files (section 12).
// Every few seconds it checks each file's modified time and size. When either
// changed, it loads and validates both: a valid set replaces the old one all at
// once; an invalid one is logged and ignored, and the old rules keep working.
// Polling is used on purpose: file-watch events are unreliable on some systems.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import { formatIssue, loadRuleFiles, RuleSetHolder, type RuleSet } from '@kubeshield/detection';
import type { RuleSource } from './detect.js';

/** Relative rule paths are resolved from the repository root, wherever the worker was started. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function resolveFromRoot(file: string): string {
  return path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
}

export interface RuleWatcherOptions {
  rulesFile: string;
  suppressionsFile: string;
  pollMs: number;
  logger: Logger;
}

async function fingerprint(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}

export class RuleWatcher implements RuleSource {
  readonly rulesFile: string;
  readonly suppressionsFile: string;
  readonly #holder = new RuleSetHolder();
  readonly #pollMs: number;
  readonly #logger: Logger;
  #lastSeen: string | null = null;
  #timer: NodeJS.Timeout | null = null;
  #checking: Promise<void> | null = null;

  constructor(opts: RuleWatcherOptions) {
    this.rulesFile = resolveFromRoot(opts.rulesFile);
    this.suppressionsFile = resolveFromRoot(opts.suppressionsFile);
    this.#pollMs = opts.pollMs;
    this.#logger = opts.logger;
  }

  current(): RuleSet | null {
    return this.#holder.current;
  }

  /** Loads the files once, then keeps polling until stop(). */
  async start(): Promise<void> {
    await this.check(true);
    this.#timer = setInterval(() => void this.check(false), this.#pollMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Reloads if either file changed (or always, when forced). Never throws. */
  check(force = false): Promise<void> {
    this.#checking ??= this.#check(force).finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #check(force: boolean): Promise<void> {
    const seen = `${await fingerprint(this.rulesFile)}|${await fingerprint(this.suppressionsFile)}`;
    if (!force && seen === this.#lastSeen) return;
    this.#lastSeen = seen;

    const result = await loadRuleFiles({ rules: this.rulesFile, suppressions: this.suppressionsFile });
    if (!result.ok) {
      this.#logger.error(
        { issues: result.issues.map(formatIssue), rules_active: this.current()?.hash ?? null },
        this.current()
          ? 'rule files are invalid; keeping the previous rules'
          : 'rule files are invalid and no rules are active; events are stored without detections until fixed',
      );
      return;
    }
    const previous = this.current()?.hash ?? null;
    this.#holder.apply(result);
    for (const warning of result.warnings) this.#logger.warn({ warning }, 'rule file warning');
    this.#logger.info(
      {
        rules: result.ruleSet.rules.length,
        suppressions: result.ruleSet.suppressions.length,
        hash: result.ruleSet.hash,
        previous,
      },
      previous ? 'rules reloaded' : 'rules loaded',
    );
  }
}
