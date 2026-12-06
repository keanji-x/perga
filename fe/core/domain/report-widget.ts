import { z } from 'zod';
import { trackMountResolutionDtoSchema } from '../api/perga-v1.js';
import {
  builtinMetricsViewSchema,
  builtinScaleViewSchema,
  editorialItemSchema,
  builtinTableViewSchema,
  isWellFormed,
  max2048CodePoints,
  rejectPrototypeField,
  tableColumnSchema,
} from './report-editorial.js';
import { flowProjectionSchema } from './report-flow.js';
import { isSafeReportValueKey, liveValueOptionsSchema, parseReportValueBinding } from './report-value-syntax.js';

export { builtinTableViewSchema } from './report-editorial.js';

export const WIDGET_MIN_HEIGHT = 48;
export const WIDGET_MAX_HEIGHT = 2400;
const INLINE_WIDGET_USES = Object.freeze(['builtin:metrics', 'builtin:scale', 'builtin:table', 'builtin:list'] as const);

const identifierSchema = z.string().refine(
  (value) => /[^\p{White_Space}]/u.test(value) && isWellFormed(value) && Array.from(value).length <= 2048,
  'Expected a non-empty identifier with valid Unicode',
);

export const builtinListViewSchema = z.strictObject({
  items: z.array(z.preprocess(rejectPrototypeField, editorialItemSchema)).max(100),
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  groups: z.array(max2048CodePoints(z.string().min(1))).max(100).nullish(),
});

function isHtmlWidget(use: string): boolean {
  return use.startsWith('./widgets/') && use.toLowerCase().endsWith('.html')
    && !use.includes('\\') && !use.includes(':') && !use.includes('\0')
    && use.slice(2).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}
const widgetPresentationSchema = z.strictObject({
  /** Default `seamless` for HTML widgets (zero white box, transparent bg, auto-height). */
  chrome: z.enum(['seamless', 'framed']).optional(),
  title: max2048CodePoints(z.string()).nullish(),
  height: z.number().min(WIDGET_MIN_HEIGHT).max(WIDGET_MAX_HEIGHT).nullish(),
});

const projectedWidgetSchema = z.strictObject({
  ...widgetPresentationSchema.shape,
  use: identifierSchema,
  /** Key declared by the active template, or `flow` for the native flow projection. */
  view: identifierSchema,
  data: z.never().optional(),
}).superRefine(({ use, view }, ctx) => {
  if (use === 'builtin:flow') {
    if (view !== 'flow') ctx.addIssue({ code: 'custom', path: ['view'], message: 'Expected view flow' });
  } else if (use === 'builtin:memory') {
    if (view !== 'pinned' && view !== 'topics') {
      ctx.addIssue({ code: 'custom', path: ['view'], message: 'Expected view pinned or topics' });
    }
  } else if (!INLINE_WIDGET_USES.some((builtin) => builtin === use) && !isHtmlWidget(use)) {
    ctx.addIssue({ code: 'custom', path: ['use'], message: 'Expected a supported built-in or ./widgets/*.html' });
  }
});

const valueBindingSchema = z.string().refine((binding) => parseReportValueBinding(binding) !== null,
  'Expected a safe val:, data:, or ref: path of at most 256 characters');

const declarativeColumnSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  ...tableColumnSchema.shape,
  key: tableColumnSchema.shape.key.refine((key) => key.trim() !== '' && isSafeReportValueKey(key), 'Invalid column key'),
  ...liveValueOptionsSchema.shape,
  markdown: z.boolean().optional(),
}));

const summaryBindingSchema = z.preprocess(rejectPrototypeField, z.strictObject({ ...liveValueOptionsSchema.shape, from: valueBindingSchema }));

// Zod records skip __proto__ during parsing. Reject it on the input before that can hide it.
const summaryCellsSchema = z.unknown().refine((value) =>
  value === null || typeof value !== 'object' || !Object.hasOwn(value, '__proto__'), 'Invalid summary column key')
  .pipe(z.record(z.string(), z.union([max2048CodePoints(z.string()), summaryBindingSchema])));

const declarativeTablePayloadSchema = z.strictObject({
  ...widgetPresentationSchema.shape,
  use: z.literal('builtin:table'),
  from: valueBindingSchema,
  columns: z.array(declarativeColumnSchema).min(1).max(12),
  summary: summaryCellsSchema.optional(),
  view: z.never().optional(),
  data: z.never().optional(),
}).superRefine(({ columns, summary }, ctx) => {
  const keys = new Set(columns.map(({ key }) => key));
  if (keys.size !== columns.length) {
    ctx.addIssue({ code: 'custom', path: ['columns'], message: 'Column keys must be unique' });
  }
  for (const key of Object.keys(summary ?? {})) {
    if (!keys.has(key)) {
      ctx.addIssue({ code: 'custom', path: ['summary', key], message: 'Summary key must name a column' });
    }
  }
});

export type DeclarativeTablePayload = z.infer<typeof declarativeTablePayloadSchema>;

function inlineWidget<const Use extends (typeof INLINE_WIDGET_USES)[number], Data extends z.ZodType>(
  use: Use,
  data: Data,
) {
  return z.strictObject({
    ...widgetPresentationSchema.shape,
    use: z.literal(use),
    data,
    view: z.never().optional(),
  });
}

const inlineWidgetSchema = z.discriminatedUnion('use', [
  inlineWidget('builtin:metrics', builtinMetricsViewSchema),
  inlineWidget('builtin:scale', builtinScaleViewSchema),
  inlineWidget('builtin:table', z.preprocess(rejectPrototypeField, builtinTableViewSchema)),
  inlineWidget('builtin:list', z.preprocess(rejectPrototypeField, builtinListViewSchema)),
]);

export const widgetBlockPayloadSchema = z.preprocess(
  rejectPrototypeField,
  z.union([projectedWidgetSchema, inlineWidgetSchema, declarativeTablePayloadSchema]),
);

export type WidgetBlockPayload = z.infer<typeof widgetBlockPayloadSchema>;

export const templateViewDiagnosticSchema = z.object({
  view: z.string(),
  message: z.string(),
});

export const templateViewsProjectionSchema = z.object({
  templateId: z.string().default(''),
  views: z.record(z.string(), z.unknown()).default({}),
  widgets: z.record(z.string(), z.string()).default({}),
  dataRev: z.number().int().nonnegative().default(0),
  data: z.unknown().optional(),
  computed: z.unknown().optional(),
  refs: z.record(z.string(), z.unknown()).nullish(),
  sourceTrackIds: z.array(z.string()).nullish(),
  mounts: z.array(trackMountResolutionDtoSchema).nullish(),
  computeRev: z.number().int().nonnegative().default(0),
  flowRev: z.number().int().nonnegative().default(0),
  flow: flowProjectionSchema.nullish(),
  diagnostics: z.array(templateViewDiagnosticSchema).default([]),
});

export type TemplateViewsProjection = z.infer<typeof templateViewsProjectionSchema>;

export type TemplateViewsState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'error'; message: string }>
  | Readonly<{ status: 'ready'; projection: TemplateViewsProjection }>;

export function isTemplateViewsState(
  value: TemplateViewsProjection | TemplateViewsState | undefined,
): value is TemplateViewsState {
  return value !== undefined && 'status' in value;
}
