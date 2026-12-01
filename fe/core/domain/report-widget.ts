import { z } from 'zod';
import {
  builtinMetricsViewSchema,
  builtinScaleViewSchema,
  editorialItemSchema,
  builtinTableViewSchema,
  isWellFormed,
  max2048CodePoints,
  rejectPrototypeField,
} from './report-editorial.js';
import { flowProjectionSchema } from './report-flow.js';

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
  } else if (!INLINE_WIDGET_USES.some((builtin) => builtin === use) && !isHtmlWidget(use)) {
    ctx.addIssue({ code: 'custom', path: ['use'], message: 'Expected a supported built-in or ./widgets/*.html' });
  }
});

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
  z.union([projectedWidgetSchema, inlineWidgetSchema]),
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
  flowRev: z.number().int().nonnegative().default(0),
  flow: flowProjectionSchema.nullish(),
  diagnostics: z.array(templateViewDiagnosticSchema).default([]),
});

export type TemplateViewsProjection = z.infer<typeof templateViewsProjectionSchema>;

export type TemplateViewsState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'error'; message: string }>
  | Readonly<{ status: 'ready'; projection: TemplateViewsProjection }>;
