import { z } from 'zod';

function codePointText(max: number, schema = z.string()) {
  return schema.refine(isWellFormed, 'Expected valid Unicode')
    .refine(value => Array.from(value).length <= max, `Must contain at most ${max} Unicode code points`);
}

export function max2048CodePoints(schema: z.ZodString) {
  return codePointText(2048, schema);
}

export function isWellFormed(text: string): boolean {
  return !/[\uD800-\uDFFF]/u.test(text);
}

/** Zod drops this key before its strict-object check. Inspect the raw JSON object first. */
export function rejectPrototypeField(value: unknown, ctx: z.RefinementCtx): unknown {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, '__proto__')) {
    ctx.addIssue({ code: 'custom', path: ['__proto__'], message: 'Unsupported field' });
  }
  return value;
}

export const EDITORIAL_STATUSES = Object.freeze(['done', 'running', 'pending', 'blocked'] as const);
export type EditorialListStatus = (typeof EDITORIAL_STATUSES)[number];

export const EDITORIAL_CHECK_STATUSES = Object.freeze(['pass', 'running', 'fail', 'pending'] as const);
export type EditorialCheckStatus = (typeof EDITORIAL_CHECK_STATUSES)[number];

export const EDITORIAL_TONES = Object.freeze(['neutral', 'good', 'warn', 'bad', 'accent'] as const);
export const BUILTIN_TABLE_MAX_ROWS = 100;

export const tableColumnSchema = z.strictObject({
  key: z.string().min(1).max(64).refine((value) => value !== '__proto__', 'Column key cannot be __proto__'),
  label: max2048CodePoints(z.string().min(1)),
  align: z.enum(['left', 'right', 'center']).optional(),
});

// Existing template projections can contain long cells. The backend limits inline writes.
export const tableCellContentSchema = z.strictObject({
  text: z.string(),
  tone: z.enum(EDITORIAL_TONES).optional(),
  code: z.string().optional(),
  tag: z.string().optional(),
  check: z.boolean().optional(),
  markdown: z.boolean().optional(),
  meter: z.number().finite().min(0).max(1).nullish(),
});

export const tableCellSchema = z.union([
  z.string(),
  z.preprocess(rejectPrototypeField, tableCellContentSchema),
]);
export type TableCell = z.infer<typeof tableCellSchema>;

export const builtinTableViewSchema = z.strictObject({
  columns: z.array(z.preprocess(rejectPrototypeField, tableColumnSchema)).min(1).max(12),
  rows: z.array(z.record(z.string(), z.unknown())).max(BUILTIN_TABLE_MAX_ROWS),
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
}).transform((view, ctx) => {
  const keys = new Set(view.columns.map(({ key }) => key));
  if (keys.size !== view.columns.length) {
    ctx.addIssue({ code: 'custom', path: ['columns'], message: 'Column keys must be unique' });
    return z.NEVER;
  }

  const nullableCell = tableCellSchema.nullish();
  const rows = view.rows.map((row, index) => {
    const projected: Record<string, TableCell | null | undefined> = {};
    for (const key of keys) {
      if (!Object.hasOwn(row, key)) continue;
      const cell = nullableCell.safeParse(row[key]);
      if (cell.success) {
        projected[key] = cell.data;
      } else {
        for (const issue of cell.error.issues) {
          ctx.addIssue({ ...issue, path: ['rows', index, key, ...issue.path] });
        }
      }
    }
    return projected;
  });
  return { ...view, rows };
});

const editorialMetricSchema = z.strictObject({
  label: codePointText(120, z.string().min(1)),
  value: codePointText(64, z.string().min(1)),
  delta: codePointText(64).nullish(),
  tone: z.enum(EDITORIAL_TONES).nullish(),
  note: codePointText(160).nullish(),
  sparkline: z.array(z.number().finite()).min(2).max(24).nullish(),
});

const editorialScaleCurrentSchema = z.strictObject({
  value: z.number().finite(),
  label: codePointText(64).nullish(),
  display: codePointText(64).nullish(),
});

const editorialScalePointSchema = z.strictObject({
  value: z.number().finite(),
  label: codePointText(64).nullish(),
  display: codePointText(64).nullish(),
  emphasis: z.boolean().nullish(),
  tone: z.enum(EDITORIAL_TONES).nullish(),
  note: codePointText(512).nullish(),
});

export const builtinMetricsViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  items: z.array(z.preprocess(rejectPrototypeField, editorialMetricSchema)).min(1).max(6),
}));

export const builtinScaleViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  unit: codePointText(32).nullish(),
  current: z.preprocess(rejectPrototypeField, editorialScaleCurrentSchema).nullish(),
  points: z.array(z.preprocess(rejectPrototypeField, editorialScalePointSchema)).min(2).max(8),
}));

const sankeyNodeId = z.string().min(1).max(64)
  .refine(isWellFormed, 'Expected valid Unicode')
  .refine(id => id !== '__proto__', 'Node ID cannot be __proto__');
const sankeyAmount = z.number().finite().min(1e-12).max(1e15);
const sankeyNodeSchema = z.strictObject({
  id: sankeyNodeId,
  label: codePointText(120, z.string().min(1)),
  tone: z.enum(EDITORIAL_TONES).nullish(),
  emphasis: z.boolean().nullish(),
  display: codePointText(64).nullish(),
  delta: codePointText(64).nullish(),
  note: codePointText(512).nullish(),
});
const sankeyLinkSchema = z.strictObject({
  source: sankeyNodeId,
  target: sankeyNodeId,
  value: sankeyAmount,
  tone: z.enum(EDITORIAL_TONES).nullish(),
  note: codePointText(512).nullish(),
});

export function sankeyEdgeKey(source: string, target: string): string {
  return JSON.stringify([source, target]);
}

export const builtinSankeyViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  unit: codePointText(32).nullish(),
  baseValue: sankeyAmount.nullish(),
  nodes: z.array(z.preprocess(rejectPrototypeField, sankeyNodeSchema)).min(2).max(32),
  links: z.array(z.preprocess(rejectPrototypeField, sankeyLinkSchema)).min(1).max(64),
}).superRefine(({ nodes, links }, ctx) => {
  const ids = new Set(nodes.map(node => node.id));
  if (ids.size !== nodes.length) {
    ctx.addIssue({ code: 'custom', path: ['nodes'], message: 'Node IDs must be unique' });
    return;
  }
  const edges = new Set<string>();
  for (const [index, { source, target }] of links.entries()) {
    const key = sankeyEdgeKey(source, target);
    if (!ids.has(source) || !ids.has(target) || source === target || edges.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['links', index], message: 'Expected a unique edge between distinct declared nodes' });
      return;
    }
    edges.add(key);
  }
  if (sankeyDepths({ nodes, links }).size !== nodes.length) {
    ctx.addIssue({ code: 'custom', path: ['links'], message: 'Flow must be acyclic' });
  }
}));

/** Longest-path depths for nodes visited by Kahn's algorithm. Endpoints must exist. */
export function sankeyDepths({ nodes, links }: BuiltinSankeyView): Map<string, number> {
  const incoming = new Map(nodes.map(({ id }) => [id, 0]));
  const outgoing = new Map(nodes.map(({ id }) => [id, [] as string[]]));
  for (const { source, target } of links) {
    outgoing.get(source)!.push(target);
    incoming.set(target, incoming.get(target)! + 1);
  }
  const ready = nodes.filter(({ id }) => incoming.get(id) === 0).map(({ id }) => id);
  const depths = new Map(ready.map(id => [id, 0]));
  for (const id of ready) {
    for (const target of outgoing.get(id)!) {
      const count = incoming.get(target)! - 1;
      incoming.set(target, count);
      depths.set(target, Math.max(depths.get(target) ?? 0, depths.get(id)! + 1));
      if (count === 0) ready.push(target);
    }
  }
  return new Map(ready.map(id => [id, depths.get(id)!]));
}

const editorialCheckSchema = z.strictObject({
  label: max2048CodePoints(z.string().min(1)),
  status: z.enum(EDITORIAL_CHECK_STATUSES),
  detail: max2048CodePoints(z.string()).nullish(),
  command: max2048CodePoints(z.string()).nullish(),
  output: max2048CodePoints(z.string()).nullish(),
});

export const editorialItemSchema = z.strictObject({
  id: z.string().min(1).max(120),
  title: max2048CodePoints(z.string().min(1)),
  status: z.enum(EDITORIAL_STATUSES).default('pending'),
  date: max2048CodePoints(z.string()).nullish(),
  subtitle: max2048CodePoints(z.string()).nullish(),
  badge: max2048CodePoints(z.string()).nullish(),
  tone: z.enum(EDITORIAL_TONES).nullish(),
  meta: max2048CodePoints(z.string()).nullish(),
  sessionId: z.string().min(1).max(160).nullish(),
  taskKey: z.string().min(1).max(160).nullish(),
  group: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  bullets: z.array(max2048CodePoints(z.string().min(1))).max(12).nullish(),
  note: max2048CodePoints(z.string()).nullish(),
  table: z.preprocess(rejectPrototypeField, builtinTableViewSchema).nullish(),
  checks: z.array(z.preprocess(rejectPrototypeField, editorialCheckSchema)).max(16).nullish(),
});

export type BuiltinTableView = z.infer<typeof builtinTableViewSchema>;
export type BuiltinMetricsView = z.infer<typeof builtinMetricsViewSchema>;
export type BuiltinScaleView = z.infer<typeof builtinScaleViewSchema>;
export type BuiltinSankeyView = z.infer<typeof builtinSankeyViewSchema>;
export type EditorialCheck = z.infer<typeof editorialCheckSchema>;
export type EditorialListItem = z.infer<typeof editorialItemSchema>;
