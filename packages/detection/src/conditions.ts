// The rule language's conditions (section 9.2). A condition is compiled once,
// when the file loads, into a plain function. Nothing in a rule file is ever
// run as code, and there is deliberately no regular-expression operator.
//
// Missing data never matches: every operator except `exists` returns false
// when the field is missing, so `not` around a condition is the way to say
// "this field is absent or different".
import net from 'node:net';
import picomatch from 'picomatch';
import { FIELD_TYPES, isFieldName, type FieldName, type FieldType, type FieldValue, type Getter } from './fields.js';
import { LIMITS } from './schema.js';

export type Predicate = (get: Getter) => boolean;

export const OPERATORS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'prefix',
  'glob',
  'in_glob',
  'exists',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_public_ip',
  'in_cidr',
] as const;
export type Operator = (typeof OPERATORS)[number];

// Which kinds of field each operator works on. Checked at load time.
const OPERATOR_FIELD_TYPES: Record<Operator, readonly FieldType[]> = {
  eq: ['string', 'number', 'boolean'],
  neq: ['string', 'number', 'boolean'],
  in: ['string', 'number'],
  not_in: ['string', 'number'],
  contains: ['list', 'string'], // item in a list (tags), or substring in text
  prefix: ['string'],
  glob: ['string'],
  in_glob: ['string'],
  exists: ['string', 'number', 'boolean', 'list'],
  gt: ['number'],
  gte: ['number'],
  lt: ['number'],
  lte: ['number'],
  is_public_ip: ['string'],
  in_cidr: ['string'],
};

const REGEX_LIKE = /^(regex|regexp|re|match|matches|pattern)$/i;

export interface CompileIssue {
  path: string;
  message: string;
}

export interface CompileContext {
  aliases: ReadonlyMap<string, readonly string[]>;
  issues: CompileIssue[];
}

const NEVER: Predicate = () => false;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(ctx: CompileContext, path: string, message: string): Predicate {
  ctx.issues.push({ path, message });
  return NEVER;
}

function quoteList(items: readonly string[]): string {
  return items.map((s) => `"${s}"`).join(', ');
}

/**
 * Compiles one condition. Problems are added to ctx.issues (the result is then
 * a predicate that never matches and must not be used).
 * `combinators` counts the all / any / not levels above this condition.
 */
export function compileCondition(raw: unknown, path: string, ctx: CompileContext, combinators = 0): Predicate {
  if (!isObject(raw)) return fail(ctx, path, 'must be a condition: {field, op, value}, all, any, not or rule_alias');
  const keys = Object.keys(raw);

  for (const combinator of ['all', 'any', 'not'] as const) {
    if (!(combinator in raw)) continue;
    if (keys.length !== 1) return fail(ctx, path, `"${combinator}" must be the only key, found ${quoteList(keys)}`);
    if (combinators + 1 > LIMITS.depth) {
      return fail(ctx, path, `conditions are nested more than ${LIMITS.depth} levels deep`);
    }
    if (combinator === 'not') {
      const inner = compileCondition(raw.not, `${path}.not`, ctx, combinators + 1);
      return (get) => !inner(get);
    }
    const list = raw[combinator];
    if (!Array.isArray(list) || list.length === 0) {
      return fail(ctx, `${path}.${combinator}`, 'must be a non-empty list of conditions');
    }
    const parts = list.map((c, i) => compileCondition(c, `${path}.${combinator}[${i}]`, ctx, combinators + 1));
    return combinator === 'all' ? (get) => parts.every((p) => p(get)) : (get) => parts.some((p) => p(get));
  }

  if ('rule_alias' in raw) {
    if (keys.length !== 1) return fail(ctx, path, `"rule_alias" must be the only key, found ${quoteList(keys)}`);
    const name = raw.rule_alias;
    const names = typeof name === 'string' ? ctx.aliases.get(name) : undefined;
    if (!names) return fail(ctx, `${path}.rule_alias`, `unknown alias "${String(name)}" (define it under rule_aliases)`);
    const set = new Set(names);
    return (get) => {
      const v = get('rule');
      return typeof v === 'string' && set.has(v);
    };
  }

  return compileLeaf(raw, path, ctx);
}

function compileLeaf(raw: Record<string, unknown>, path: string, ctx: CompileContext): Predicate {
  const extra = Object.keys(raw).filter((k) => k !== 'field' && k !== 'op' && k !== 'value');
  if (extra.length > 0) {
    return fail(
      ctx,
      path,
      `unknown key ${quoteList(extra)} (a condition is {field, op, value}, or all, any, not, rule_alias)`,
    );
  }
  const { field, op, value } = raw;
  if (typeof field !== 'string') return fail(ctx, `${path}.field`, 'is required');
  if (!isFieldName(field)) return fail(ctx, `${path}.field`, `unknown field "${field}"`);
  if (typeof op !== 'string') return fail(ctx, `${path}.op`, 'is required');
  if (!(OPERATORS as readonly string[]).includes(op)) {
    return fail(
      ctx,
      `${path}.op`,
      REGEX_LIKE.test(op)
        ? `"${op}" is not allowed: there is no regular-expression operator (use prefix, glob or in_glob)`
        : `unknown operator "${op}" (allowed: ${OPERATORS.join(', ')})`,
    );
  }
  const operator = op as Operator;
  const type = FIELD_TYPES[field];
  if (!OPERATOR_FIELD_TYPES[operator].includes(type)) {
    return fail(ctx, `${path}.op`, `"${operator}" cannot be used on the ${type} field "${field}"`);
  }
  return compileOperator(operator, field, type, value, `${path}.value`, ctx);
}

type Scalar = string | number | boolean;

function scalarOf(type: FieldType, v: unknown): v is Scalar {
  if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (type === 'boolean') return typeof v === 'boolean';
  return typeof v === 'string';
}

function sameKind(type: FieldType, v: FieldValue): boolean {
  if (type === 'number') return typeof v === 'number';
  if (type === 'boolean') return typeof v === 'boolean';
  if (type === 'list') return Array.isArray(v);
  return typeof v === 'string';
}

function listOf<T>(
  value: unknown,
  check: (v: unknown) => v is T,
  what: string,
  path: string,
  ctx: CompileContext,
): T[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    fail(ctx, path, `must be a non-empty list of ${what}`);
    return null;
  }
  if (value.length > LIMITS.listItems) {
    fail(ctx, path, `has ${value.length} items; the maximum is ${LIMITS.listItems}`);
    return null;
  }
  const bad = value.findIndex((v) => !check(v));
  if (bad !== -1) {
    fail(ctx, `${path}[${bad}]`, `must be a ${what.replace(/s$/, '')}`);
    return null;
  }
  return value as T[];
}

const isString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function compileGlob(pattern: string, path: string, ctx: CompileContext): ((s: string) => boolean) | null {
  if (pattern.length > LIMITS.patternLength) {
    fail(ctx, path, `pattern is longer than ${LIMITS.patternLength} characters`);
    return null;
  }
  try {
    // dot: true so /root/.ssh/** matches; no extglobs or negation, to keep patterns simple.
    return picomatch(pattern, { dot: true, noextglob: true, nonegate: true });
  } catch (err) {
    fail(ctx, path, `invalid glob pattern: ${(err as Error).message}`);
    return null;
  }
}

function compileOperator(
  op: Operator,
  field: FieldName,
  type: FieldType,
  value: unknown,
  path: string,
  ctx: CompileContext,
): Predicate {
  switch (op) {
    case 'exists':
    case 'is_public_ip':
      if (value !== undefined) return fail(ctx, path, `"${op}" takes no value`);
      if (op === 'exists') return (get) => get(field) !== null;
      return (get) => {
        const v = get(field);
        return typeof v === 'string' && isPublicIp(v);
      };

    case 'eq':
    case 'neq': {
      if (!scalarOf(type, value)) return fail(ctx, path, `must be a ${type} (the type of "${field}")`);
      const expected = value;
      return op === 'eq'
        ? (get) => get(field) === expected
        : (get) => {
            const v = get(field);
            return v !== null && sameKind(type, v) && v !== expected;
          };
    }

    case 'in':
    case 'not_in': {
      const items = listOf(value, (v): v is Scalar => scalarOf(type, v), `${type}s`, path, ctx);
      if (!items) return NEVER;
      const set = new Set<unknown>(items);
      return op === 'in'
        ? (get) => {
            const v = get(field);
            return v !== null && set.has(v);
          }
        : (get) => {
            const v = get(field);
            return v !== null && sameKind(type, v) && !set.has(v);
          };
    }

    case 'contains': {
      if (!isString(value)) return fail(ctx, path, 'must be a non-empty string');
      const needle = value;
      return (get) => {
        const v = get(field);
        if (Array.isArray(v)) return v.includes(needle);
        return typeof v === 'string' && v.includes(needle);
      };
    }

    case 'prefix': {
      const prefixes = typeof value === 'string' ? (value ? [value] : null) : listOf(value, isString, 'strings', path, ctx);
      if (!prefixes) return typeof value === 'string' ? fail(ctx, path, 'must not be empty') : NEVER;
      return (get) => {
        const v = get(field);
        return typeof v === 'string' && prefixes.some((p) => v.startsWith(p));
      };
    }

    case 'glob':
    case 'in_glob': {
      const patterns =
        op === 'glob'
          ? isString(value)
            ? [value]
            : (fail(ctx, path, 'must be one glob pattern (use in_glob for a list)'), null)
          : listOf(value, isString, 'glob patterns', path, ctx);
      if (!patterns) return NEVER;
      const matchers = patterns.map((p, i) => compileGlob(p, op === 'glob' ? path : `${path}[${i}]`, ctx));
      if (matchers.some((m) => m === null)) return NEVER;
      const ok = matchers as ((s: string) => boolean)[];
      return (get) => {
        const v = get(field);
        return typeof v === 'string' && ok.some((m) => m(v));
      };
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (!scalarOf('number', value)) return fail(ctx, path, 'must be a number');
      const n = value as number;
      const cmp =
        op === 'gt' ? (v: number) => v > n : op === 'gte' ? (v: number) => v >= n : op === 'lt' ? (v: number) => v < n : (v: number) => v <= n;
      return (get) => {
        const v = get(field);
        return typeof v === 'number' && cmp(v);
      };
    }

    case 'in_cidr': {
      const cidrs = listOf(value, isString, 'CIDR ranges', path, ctx);
      if (!cidrs) return NEVER;
      const list = new net.BlockList();
      for (const [i, cidr] of cidrs.entries()) {
        const problem = addCidr(list, cidr);
        if (problem) return fail(ctx, `${path}[${i}]`, problem);
      }
      return (get) => {
        const v = get(field);
        return typeof v === 'string' && inList(list, v);
      };
    }
  }
}

function addCidr(list: net.BlockList, cidr: string): string | null {
  const [address, bits, ...rest] = cidr.split('/');
  const family = net.isIP(address ?? '');
  const prefix = Number(bits);
  const max = family === 6 ? 128 : 32;
  if (rest.length > 0 || family === 0 || bits === undefined || !/^\d{1,3}$/.test(bits) || prefix > max) {
    return `"${cidr}" is not a CIDR range like 10.0.0.0/8 or fd00::/8`;
  }
  list.addSubnet(address!, prefix, family === 6 ? 'ipv6' : 'ipv4');
  return null;
}

function inList(list: net.BlockList, address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  try {
    return list.check(address, family === 6 ? 'ipv6' : 'ipv4');
  } catch {
    return false;
  }
}

// Everything except private, loopback, link-local and unique-local ranges is
// public (section 9.2). IPv4 written in IPv6 form (::ffff:10.0.0.1) is matched
// against the IPv4 ranges by BlockList, so it cannot sneak past.
const NOT_PUBLIC = new net.BlockList();
NOT_PUBLIC.addSubnet('10.0.0.0', 8, 'ipv4'); // private
NOT_PUBLIC.addSubnet('172.16.0.0', 12, 'ipv4'); // private
NOT_PUBLIC.addSubnet('192.168.0.0', 16, 'ipv4'); // private
NOT_PUBLIC.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
NOT_PUBLIC.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local
NOT_PUBLIC.addSubnet('::1', 128, 'ipv6'); // loopback
NOT_PUBLIC.addSubnet('fe80::', 10, 'ipv6'); // link-local
NOT_PUBLIC.addSubnet('fc00::', 7, 'ipv6'); // unique-local

/** True for a valid IP address outside the private, loopback, link-local and unique-local ranges. */
export function isPublicIp(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return false;
  try {
    return !NOT_PUBLIC.check(address, family === 6 ? 'ipv6' : 'ipv4');
  } catch {
    return false; // an address BlockList cannot read is not treated as public
  }
}
