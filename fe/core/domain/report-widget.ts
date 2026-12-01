import { z } from 'zod';
import {
  builtinMetricsViewSchema,
  builtinScaleViewSchema,
  editorialItemSchema,
  inlineEditorialItemSchema,
  inlineTableViewSchema,
  max2048CodePoints,
  rejectPrototypeField,
} from './report-editorial.js';
import { flowProjectionSchema } from './report-flow.js';

export { builtinTableViewSchema } from './report-editorial.js';

export const WIDGET_MIN_HEIGHT = 48;
export const WIDGET_MAX_HEIGHT = 2400;
const MAX_INLINE_DATA_BYTES = 32_768;
const INLINE_WIDGET_USES = Object.freeze(['builtin:metrics', 'builtin:scale', 'builtin:table', 'builtin:list'] as const);

const identifierSchema = z.string().refine(
  (value) => /[^\p{White_Space}]/u.test(value) && isWellFormed(value) && Array.from(value).length <= 2048,
  'Expected a non-empty identifier with valid Unicode',
);

export const builtinListViewSchema = z.strictObject({
  items: z.array(editorialItemSchema).max(100),
  title: max2048CodePoints(z.string()).nullish(),
  summary: max2048CodePoints(z.string()).nullish(),
  groups: z.array(max2048CodePoints(z.string().min(1))).max(100).nullish(),
});

export const inlineListViewSchema = z.preprocess(rejectPrototypeField, z.strictObject({
  ...builtinListViewSchema.shape,
  items: z.array(inlineEditorialItemSchema).max(100),
}));

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isWellFormed(text: string): boolean {
  return !/[\uD800-\uDFFF]/u.test(text);
}

function isHtmlWidget(use: string): boolean {
  return use.startsWith('./widgets/') && use.toLowerCase().endsWith('.html')
    && !use.includes('\\') && !use.includes(':') && !use.includes('\0')
    && use.slice(2).split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function inlineWidgetDataSchema(use: (typeof INLINE_WIDGET_USES)[number]) {
  switch (use) {
    case 'builtin:metrics': return builtinMetricsViewSchema;
    case 'builtin:scale': return builtinScaleViewSchema;
    case 'builtin:table': return inlineTableViewSchema;
    case 'builtin:list': return inlineListViewSchema;
  }
}

function fitsInlineDataBudget(data: Record<string, unknown>): boolean {
  let valid = true;
  let compact: string;
  try {
    compact = JSON.stringify(data, (key, value: unknown) => {
      valid &&= isWellFormed(key) && (typeof value !== 'string' || isWellFormed(value));
      // JSON decoding discards the wire spelling of numbers (for example,
      // 1e20). Count their minimum size so a valid server payload still renders.
      return typeof value === 'number' ? 0 : value;
    });
  } catch {
    return false;
  }
  if (!valid || compact.length > MAX_INLINE_DATA_BYTES) return false;

  // Match the relaxed System.Text.Json encoder for strings, including astral
  // characters, which it writes as a pair of six-byte Unicode escapes.
  let bytes = 0;
  for (const character of compact) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint > 0xffff) bytes += 12;
    else if (codePoint === 0x7f || (codePoint > 0x7f && /[\p{Cc}\p{Co}\p{Cn}\p{Z}\uFEFF]/u.test(character))) bytes += 6;
    else bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : 3;
    if (bytes > MAX_INLINE_DATA_BYTES) return false;
  }
  return true;
}

const widgetPresentationSchema = z.strictObject({
  /** Default `seamless` for HTML widgets (zero white box, transparent bg, auto-height). */
  chrome: z.enum(['seamless', 'framed']).optional(),
  title: max2048CodePoints(z.string()).refine(isWellFormed, 'Expected valid Unicode').nullish(),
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

const inlineWidgetSchema = z.strictObject({
  ...widgetPresentationSchema.shape,
  use: z.enum(INLINE_WIDGET_USES),
  data: z.custom<Record<string, unknown>>(isPlainRecord, 'Expected a JSON object'),
  view: z.never().optional(),
}).superRefine(({ use, data }, ctx) => {
  if (!fitsInlineDataBudget(data)) {
    ctx.addIssue({ code: 'custom', path: ['data'], message: 'Expected valid JSON data of at most 32768 UTF-8 bytes' });
    return;
  }
  const parsed = inlineWidgetDataSchema(use).safeParse(data);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ ...issue, path: ['data', ...issue.path] });
    }
  }
});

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
