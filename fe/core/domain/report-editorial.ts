import { z } from 'zod';

function codePointText(max: number, schema = z.string()) {
  return schema.refine(value => Array.from(value).length <= max, `Must contain at most ${max} Unicode code points`);
}

export function max2048CodePoints(schema: z.ZodString) {
  return codePointText(2048, schema);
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

export const tableColumnSchema = z.strictObject({
  key: z.string().min(1).max(64).refine((value) => value !== '__proto__', 'Column key cannot be __proto__'),
  label: max2048CodePoints(z.string().min(1)),
  align: z.enum(['left', 'right', 'center']).optional(),
});

const tableMeterSchema = z.number().finite().min(0).max(1);

export const tableCellContentSchema = z.strictObject({
  text: z.string(),
  tone: z.enum(EDITORIAL_TONES).optional(),
  code: z.string().optional(),
  tag: z.string().optional(),
  check: z.boolean().optional(),
  markdown: z.boolean().optional(),
  meter: tableMeterSchema.nullish(),
});

export const tableCellSchema = z.union([z.string(), tableCellContentSchema]);
export type TableCell = z.infer<typeof tableCellSchema>;

const tableViewShape = z.strictObject({
  columns: z.array(tableColumnSchema).min(1).max(12),
  rows: z.array(z.record(z.string(), z.unknown())).max(100),
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
});

function validateTableCells(
  { columns, rows }: z.infer<typeof tableViewShape>,
  ctx: z.RefinementCtx,
  cellSchema: z.ZodType<TableCell>,
) {
  const keys = new Set<string>();
  for (const { key } of columns) {
    if (keys.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['columns'], message: 'Column keys must be unique' });
      break;
    }
    keys.add(key);
  }
  const nullableCellSchema = cellSchema.nullish();
  rows.forEach((row, rowIndex) => {
    for (const key of keys) {
      if (!Object.hasOwn(row, key)) continue;
      const parsed = nullableCellSchema.safeParse(row[key]);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ code: 'custom', path: ['rows', rowIndex, key, ...issue.path], message: issue.message });
        }
      }
    }
  });
}

function projectTableColumns(view: z.infer<typeof tableViewShape>) {
  const keys = view.columns.map(({ key }) => key);
  return {
    ...view,
    rows: view.rows.map((row) => {
      const projected: Record<string, TableCell | null | undefined> = {};
      for (const key of keys) {
        if (Object.hasOwn(row, key)) {
          projected[key] = row[key] as TableCell | null | undefined;
        }
      }
      return projected;
    }),
  };
}

export const builtinTableViewSchema = z.strictObject(tableViewShape.shape)
  .superRefine((view, ctx) => { validateTableCells(view, ctx, tableCellSchema); })
  .transform(projectTableColumns);

// Template projections may omit a meter using null. The inline wire contract
// requires a number whenever the meter field is present.
const inlineTableCellSchema = z.union([
  z.string(),
  z.preprocess(rejectPrototypeField, tableCellContentSchema.extend({ meter: tableMeterSchema.optional() })),
]);

export const inlineTableViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  ...tableViewShape.shape,
  columns: z.array(z.preprocess(rejectPrototypeField, tableColumnSchema)).min(1).max(12),
}))
  .superRefine((view, ctx) => { validateTableCells(view, ctx, inlineTableCellSchema); })
  .transform(projectTableColumns);

export const builtinMetricsViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  items: z.array(z.preprocess(rejectPrototypeField, z.strictObject({
    label: codePointText(120, z.string().min(1)),
    value: codePointText(64, z.string().min(1)),
    delta: codePointText(64).nullish(),
    tone: z.enum(EDITORIAL_TONES).nullish(),
    note: codePointText(160).nullish(),
    sparkline: z.array(z.number().finite()).min(2).max(24).nullish(),
  }))).min(1).max(6),
}));

export const builtinScaleViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  unit: codePointText(32).nullish(),
  current: z.preprocess(rejectPrototypeField, z.strictObject({
    value: z.number().finite(),
    label: codePointText(64).nullish(),
    display: codePointText(64).nullish(),
  })).nullish(),
  points: z.array(z.preprocess(rejectPrototypeField, z.strictObject({
    value: z.number().finite(),
    label: codePointText(64).nullish(),
    display: codePointText(64).nullish(),
    emphasis: z.boolean().nullish(),
    tone: z.enum(EDITORIAL_TONES).nullish(),
    note: codePointText(512).nullish(),
  }))).min(2).max(8),
}));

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
  table: builtinTableViewSchema.nullish(),
  checks: z.array(editorialCheckSchema).max(16).nullish(),
});

export const inlineEditorialItemSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  ...editorialItemSchema.shape,
  table: inlineTableViewSchema.nullish(),
  checks: z.array(z.preprocess(rejectPrototypeField, editorialCheckSchema)).max(16).nullish(),
}));

export type BuiltinTableView = z.infer<typeof builtinTableViewSchema>;
export type BuiltinMetricsView = z.infer<typeof builtinMetricsViewSchema>;
export type BuiltinScaleView = z.infer<typeof builtinScaleViewSchema>;
export type EditorialCheck = z.infer<typeof editorialCheckSchema>;
export type EditorialListItem = z.infer<typeof editorialItemSchema>;
