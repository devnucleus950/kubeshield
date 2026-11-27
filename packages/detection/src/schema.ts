// Schemas for the two rule files (sections 9.2 and 9.5). Structure is checked
// here; conditions and reason templates are checked when they are compiled
// (conditions.ts, explain.ts), so errors can name the exact field.
import { z } from 'zod';
import { CATEGORIES, STAGES } from '@kubeshield/shared';

export const LIMITS = {
  fileBytes: 1_000_000, // per rule file
  rules: 500,
  suppressions: 500,
  depth: 4, // nesting of all / any / not
  listItems: 1000, // values in one in / not_in / in_glob / in_cidr
  patternLength: 300, // one glob pattern
  reasonLength: 500, // the template, before filling
  modifiers: 10,
  valueChars: 200, // one value filled into a reason
  suppressionDays: 90,
} as const;

export const RULE_ID = /^KS-[A-Z]{2,5}-\d{3}$/;
const ALIAS_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TECHNIQUE = /^T\d{4}(\.\d{3})?$/;
const SUPPRESSION_ID = /^SUP-\d{3,}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const dateString = z
  .string()
  .regex(DATE, 'must be a date like 2026-11-27')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'is not a real date');

const modifierSchema = z.strictObject({
  when: z.unknown().optional(), // compiled (and its presence checked) in load.ts
  add: z
    .number()
    .int()
    .min(-100)
    .max(100)
    .refine((n) => n !== 0, 'must not be 0'),
  label: z.string().min(1).max(60),
});

export const ruleSchema = z.strictObject({
  id: z.string().regex(RULE_ID, 'must look like KS-RT-001'),
  version: z.number().int().min(1),
  name: z.string().min(1).max(120),
  category: z.enum(CATEGORIES),
  stage: z.enum(STAGES),
  technique: z.string().regex(TECHNIQUE, 'must look like T1059 or T1059.004').optional(),
  base_score: z.number().int().min(0).max(100),
  applies_to: z.enum(['runtime', 'k8s-watch', 'any']),
  when: z.unknown().optional(), // compiled (and its presence checked) in load.ts
  modifiers: z.array(modifierSchema).max(LIMITS.modifiers).default([]),
  reason: z.string().min(1).max(LIMITS.reasonLength),
});
export type RuleDef = z.infer<typeof ruleSchema>;

export const rulesFileSchema = z.strictObject({
  version: z.literal(1),
  // Falco rule names, kept in one place so Phase 6 is a one-list edit.
  rule_aliases: z
    .record(z.string().regex(ALIAS_NAME, 'alias names are lower_snake_case'), z.array(z.string().min(1)).min(1).max(LIMITS.listItems))
    .default({}),
  rules: z.array(z.unknown()).max(LIMITS.rules, `at most ${LIMITS.rules} rules`), // each checked with ruleSchema
});

const scopeSchema = z
  .strictObject({
    namespace: z.string().min(1).optional(),
    workload_name: z.string().min(1).optional(),
    image: z.string().min(1).optional(),
  })
  .refine(
    (s) => s.namespace !== undefined || s.workload_name !== undefined || s.image !== undefined,
    'must contain at least one of namespace, workload_name, image (global suppressions are not allowed)',
  );

const DAY_MS = 86_400_000;

export const suppressionSchema = z
  .strictObject({
    id: z.string().regex(SUPPRESSION_ID, 'must look like SUP-001'),
    rule_ids: z.array(z.string().regex(RULE_ID, 'must look like KS-RT-001')).min(1),
    scope: scopeSchema,
    reason: z.string().min(1).max(500),
    created_by: z.string().min(1).max(100),
    created_at: dateString,
    expires_at: dateString,
  })
  .superRefine((s, ctx) => {
    const days = (Date.parse(`${s.expires_at}T00:00:00Z`) - Date.parse(`${s.created_at}T00:00:00Z`)) / DAY_MS;
    if (Number.isNaN(days)) return; // the date checks above already reported it
    if (days < 0) ctx.addIssue({ code: 'custom', path: ['expires_at'], message: 'is before created_at' });
    if (days > LIMITS.suppressionDays) {
      ctx.addIssue({
        code: 'custom',
        path: ['expires_at'],
        message: `is ${days} days after created_at; the maximum is ${LIMITS.suppressionDays}`,
      });
    }
  });
export type SuppressionDef = z.infer<typeof suppressionSchema>;

export const suppressionsFileSchema = z.strictObject({
  // An empty `suppressions:` key reads as null in YAML; treat it as an empty list.
  suppressions: z
    .array(z.unknown())
    .max(LIMITS.suppressions)
    .nullable()
    .transform((v) => v ?? []),
});
