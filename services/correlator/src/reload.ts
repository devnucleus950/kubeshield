// Hot reload for rules/scoring.yaml (and the rule names the explanations use):
// re-read every 5 seconds; a valid change replaces the config at once, a broken
// one is logged and the previous good config stays in force.
import { readFile } from 'node:fs/promises';
import type { Logger } from 'pino';
import { parseScoring, type ScoringConfig } from '@kubeshield/correlation';
import { compileRuleSet } from '@kubeshield/detection';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface ReloaderOptions<T> {
  name: string;
  read: () => Promise<string>;
  parse: (text: string) => Parsed<T>;
  pollMs: number;
  logger: Logger;
}

export class Reloader<T> {
  #current: T | null = null;
  #lastText: string | null = null;
  #timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: ReloaderOptions<T>) {}

  get current(): T | null {
    return this.#current;
  }

  /** Reads once now. Returns whether a good value is loaded. */
  async check(): Promise<boolean> {
    let text: string;
    try {
      text = await this.opts.read();
    } catch (err) {
      if (this.#lastText !== '\u0000unreadable') {
        this.opts.logger.error({ file: this.opts.name, err: (err as Error).message }, 'could not read file; keeping the previous config');
      }
      this.#lastText = '\u0000unreadable';
      return this.#current !== null;
    }
    if (text === this.#lastText) return this.#current !== null;
    this.#lastText = text;
    const parsed = this.opts.parse(text);
    if (parsed.ok) {
      const first = this.#current === null;
      this.#current = parsed.value;
      this.opts.logger.info({ file: this.opts.name }, first ? 'config loaded' : 'config reloaded');
    } else {
      this.opts.logger.error({ file: this.opts.name, error: parsed.error }, 'invalid config file; keeping the previous config');
    }
    return this.#current !== null;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.check(), this.opts.pollMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}

export function scoringReloader(path: string, logger: Logger, pollMs = 5000): Reloader<ScoringConfig> {
  return new Reloader({
    name: path,
    read: () => readFile(path, 'utf8'),
    parse: (text) => {
      const r = parseScoring(text);
      return r.ok ? { ok: true, value: r.config } : { ok: false, error: r.error };
    },
    pollMs,
    logger,
  });
}

/** Rule id -> rule name, for the explanation timeline. */
export function ruleNamesReloader(paths: { rules: string; suppressions: string }, logger: Logger, pollMs = 5000): Reloader<Map<string, string>> {
  return new Reloader({
    name: paths.rules,
    read: async () => `${await readFile(paths.rules, 'utf8')}\u0000${await readFile(paths.suppressions, 'utf8')}`,
    parse: (text) => {
      const [rules, suppressions] = text.split('\u0000');
      const r = compileRuleSet({ rules: { name: paths.rules, text: rules ?? '' }, suppressions: { name: paths.suppressions, text: suppressions ?? '' } });
      if (!r.ok) return { ok: false, error: `${r.issues.length} problem(s), first: ${r.issues[0]?.message ?? 'unknown'}` };
      return { ok: true, value: new Map(r.ruleSet.rules.map((rule) => [rule.id, rule.name])) };
    },
    pollMs,
    logger,
  });
}
