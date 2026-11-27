// Reads, validates and compiles the rule and suppression files into a RuleSet.
// Every problem is reported with the file, the rule (or suppression) id and the
// field, so a typo is easy to find. A failed load never replaces a good one:
// RuleSetHolder keeps the last good set.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import type { z } from 'zod';
import type { Category, Stage } from '@kubeshield/shared';
import { compileCondition, type CompileContext, type Predicate } from './conditions.js';
import { placeholders } from './explain.js';
import { isFieldName } from './fields.js';
import { LIMITS, ruleSchema, rulesFileSchema, suppressionSchema, suppressionsFileSchema } from './schema.js';
import { compileSuppression, isActive, type CompiledSuppression } from './suppress.js';

export interface CompiledModifier {
  label: string;
  add: number;
  match: Predicate;
}

export interface CompiledRule {
  id: string;
  version: number;
  name: string;
  category: Category;
  stage: Stage;
  technique: string | null;
  baseScore: number;
  appliesTo: 'runtime' | 'k8s-watch' | 'any';
  match: Predicate;
  modifiers: readonly CompiledModifier[];
  reason: string;
}

export interface RuleSet {
  rules: readonly CompiledRule[];
  suppressions: readonly CompiledSuppression[];
  /** Short fingerprint of both files, logged when rules are swapped. */
  hash: string;
}

export interface LoadIssue {
  file: string;
  /** Rule or suppression id (or its position when it has no usable id). */
  item?: string;
  path: string;
  message: string;
}

export type LoadResult = { ok: true; ruleSet: RuleSet; warnings: string[] } | { ok: false; issues: LoadIssue[] };

export interface SourceFile {
  name: string; // shown in messages, e.g. rules/detections.yaml
  text: string;
}

export function formatIssue(i: LoadIssue): string {
  return `${i.file}: ${i.item ? `${i.item}: ` : ''}${i.path || (i.item ? '(top level)' : '(file)')}: ${i.message}`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>(
    (out, key) => (typeof key === 'number' ? `${out}[${key}]` : out ? `${out}.${String(key)}` : String(key)),
    '',
  );
}

function zodIssues(error: z.ZodError, file: string, item?: string, prefix = ''): LoadIssue[] {
  return error.issues.map((i) => {
    const sub = formatPath(i.path);
    return { file, item, path: prefix && sub ? `${prefix}.${sub}` : prefix || sub, message: i.message };
  });
}

function parseYaml(src: SourceFile, issues: LoadIssue[]): unknown {
  const bytes = Buffer.byteLength(src.text, 'utf8');
  if (bytes > LIMITS.fileBytes) {
    issues.push({ file: src.name, path: '', message: `file is ${bytes} bytes; the maximum is ${LIMITS.fileBytes} (1 MB)` });
    return undefined;
  }
  // YAML 1.2 core schema: no custom types, dates stay strings, alias expansion is capped.
  const doc = parseDocument(src.text, { uniqueKeys: true, prettyErrors: true });
  if (doc.errors.length > 0) {
    for (const e of doc.errors) {
      const line = e.linePos?.[0]?.line;
      issues.push({ file: src.name, path: line ? `line ${line}` : '', message: e.message.split('\n')[0] ?? e.message });
    }
    return undefined;
  }
  return doc.toJS({ maxAliasCount: 100 });
}

function itemLabel(raw: unknown, kind: string, index: number): string {
  return isObject(raw) && typeof raw.id === 'string' && raw.id.length <= 40 ? raw.id : `${kind}[${index}]`;
}

function compileRules(src: SourceFile, issues: LoadIssue[]): CompiledRule[] {
  const data = parseYaml(src, issues);
  if (data === undefined) return [];
  const file = rulesFileSchema.safeParse(data ?? {});
  if (!file.success) {
    issues.push(...zodIssues(file.error, src.name));
    return [];
  }
  const aliases = new Map(Object.entries(file.data.rule_aliases));
  const seen = new Map<string, number>();
  const rules: CompiledRule[] = [];

  file.data.rules.forEach((raw, index) => {
    const item = itemLabel(raw, 'rules', index);
    const before = issues.length;
    const parsed = ruleSchema.safeParse(raw);
    if (!parsed.success) issues.push(...zodIssues(parsed.error, src.name, item));

    if (isObject(raw) && typeof raw.id === 'string') {
      const first = seen.get(raw.id);
      if (first !== undefined) issues.push({ file: src.name, item, path: 'id', message: `duplicate rule id (also rules[${first}])` });
      else seen.set(raw.id, index);
    }

    // Conditions and the reason are checked even when the structure has problems,
    // so one load reports everything wrong with the rule.
    const ctx: CompileContext = { aliases, issues: [] };
    let match: Predicate | undefined;
    const modifiers: CompiledModifier[] = [];
    if (isObject(raw)) {
      if (raw.when === undefined) ctx.issues.push({ path: 'when', message: 'is required' });
      else match = compileCondition(raw.when, 'when', ctx);
      if (Array.isArray(raw.modifiers)) {
        raw.modifiers.forEach((m, k) => {
          if (!isObject(m)) return; // reported by the schema
          if (m.when === undefined) {
            ctx.issues.push({ path: `modifiers[${k}].when`, message: 'is required' });
            return;
          }
          const pred = compileCondition(m.when, `modifiers[${k}].when`, ctx);
          if (typeof m.label === 'string' && typeof m.add === 'number') modifiers.push({ label: m.label, add: m.add, match: pred });
        });
      }
      if (typeof raw.reason === 'string') {
        for (const name of placeholders(raw.reason)) {
          if (!isFieldName(name)) ctx.issues.push({ path: 'reason', message: `unknown placeholder {${name}}` });
        }
      }
    }
    issues.push(...ctx.issues.map((i) => ({ file: src.name, item, ...i })));

    if (issues.length === before && parsed.success && match) {
      const r = parsed.data;
      rules.push({
        id: r.id,
        version: r.version,
        name: r.name,
        category: r.category,
        stage: r.stage,
        technique: r.technique ?? null,
        baseScore: r.base_score,
        appliesTo: r.applies_to,
        match,
        modifiers,
        reason: r.reason,
      });
    }
  });
  return rules;
}

function compileSuppressions(
  src: SourceFile,
  ruleIds: ReadonlySet<string> | null,
  now: Date,
  issues: LoadIssue[],
  warnings: string[],
): CompiledSuppression[] {
  const data = parseYaml(src, issues);
  if (data === undefined) return [];
  const file = suppressionsFileSchema.safeParse(data ?? {});
  if (!file.success) {
    issues.push(...zodIssues(file.error, src.name));
    return [];
  }
  const seen = new Set<string>();
  const active: CompiledSuppression[] = [];
  file.data.suppressions.forEach((raw, index) => {
    const item = itemLabel(raw, 'suppressions', index);
    const parsed = suppressionSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push(...zodIssues(parsed.error, src.name, item));
      return;
    }
    const s = parsed.data;
    if (seen.has(s.id)) {
      issues.push({ file: src.name, item, path: 'id', message: 'duplicate suppression id' });
      return;
    }
    seen.add(s.id);
    // A suppression naming a rule that does not exist is almost always a typo.
    // (Skipped when the rules file itself failed, to avoid a flood of follow-on errors.)
    const unknown = ruleIds ? s.rule_ids.filter((id) => !ruleIds.has(id)) : [];
    if (unknown.length > 0) {
      issues.push({ file: src.name, item, path: 'rule_ids', message: `unknown rule id ${unknown.join(', ')}` });
      return;
    }
    const compiled = compileSuppression(s);
    if (!isActive(compiled, now)) {
      warnings.push(`${src.name}: suppression ${s.id} expired on ${s.expires_at} and is ignored`);
      return;
    }
    active.push(compiled);
  });
  return active;
}

/** Validates and compiles both files. Pure: no file access. */
export function compileRuleSet(sources: { rules: SourceFile; suppressions: SourceFile; now?: Date }): LoadResult {
  const issues: LoadIssue[] = [];
  const warnings: string[] = [];
  const rules = compileRules(sources.rules, issues);
  const rulesOk = issues.length === 0;
  const suppressions = compileSuppressions(
    sources.suppressions,
    rulesOk ? new Set(rules.map((r) => r.id)) : null,
    sources.now ?? new Date(),
    issues,
    warnings,
  );
  if (issues.length > 0) return { ok: false, issues };
  const hash = createHash('sha256')
    .update(sources.rules.text)
    .update('\0')
    .update(sources.suppressions.text)
    .digest('hex')
    .slice(0, 12);
  return { ok: true, ruleSet: { rules, suppressions, hash }, warnings };
}

async function readLimited(path: string): Promise<SourceFile | LoadIssue> {
  try {
    const { size } = await stat(path);
    if (size > LIMITS.fileBytes) {
      return { file: path, path: '', message: `file is ${size} bytes; the maximum is ${LIMITS.fileBytes} (1 MB)` };
    }
    return { name: path, text: await readFile(path, 'utf8') };
  } catch (err) {
    return { file: path, path: '', message: `cannot read: ${(err as Error).message}` };
  }
}

/** Reads the two files (each at most 1 MB) from fixed paths and compiles them. */
export async function loadRuleFiles(paths: { rules: string; suppressions: string }, now = new Date()): Promise<LoadResult> {
  const [rules, suppressions] = await Promise.all([readLimited(paths.rules), readLimited(paths.suppressions)]);
  const failed = [rules, suppressions].filter((f): f is LoadIssue => 'message' in f);
  if (failed.length > 0) return { ok: false, issues: failed };
  return compileRuleSet({ rules: rules as SourceFile, suppressions: suppressions as SourceFile, now });
}

/** Holds the current rule set. A failed load leaves the last good set in place. */
export class RuleSetHolder {
  #current: RuleSet | null = null;

  get current(): RuleSet | null {
    return this.#current;
  }

  /** Swaps in the new set if the load succeeded. Returns whether it swapped. */
  apply(result: LoadResult): boolean {
    if (!result.ok) return false;
    this.#current = result.ruleSet;
    return true;
  }
}
