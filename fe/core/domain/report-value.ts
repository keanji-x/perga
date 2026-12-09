import { z } from 'zod';
import {
  BUILTIN_TABLE_MAX_ROWS, rejectPrototypeField, tableCellContentSchema,
  type BuiltinTableView, type EDITORIAL_TONES, type TableCell,
} from './report-editorial.js';
import {
  isReportValuePath, isSafeReportValueKey, liveValueOptionsSchema, parseReportValueBinding, parseReportValuePath,
  type LiveValueOptions, type ReportValuePath,
} from './report-value-syntax.js';
import type { DeclarativeTablePayload, TemplateViewsProjection } from './report-widget.js';

// URLSearchParams is available on web and Node. Core's TypeScript library is ES-only.
declare const URLSearchParams: new (query: string) => {
  readonly size: number;
  get(name: string): string | null;
  keys(): Iterable<string>;
};

export type ReportValueLinkTarget =
  | Readonly<{ valid: false; destination: string }>
  | Readonly<ReportValuePath & { valid: true; destination: string; options: LiveValueOptions }>;

/** Malformed destinations under a live-value prefix still belong to this renderer. */
export function parseReportValueLink(destination: string): ReportValueLinkTarget | null {
  const root = destination.startsWith('perga://val/') ? 'val'
    : destination.startsWith('perga://data/') ? 'data'
    : destination.startsWith('perga://ref/') ? 'ref' : null;
  if (root === null) return null;
  const invalid = { valid: false as const, destination };
  if (destination.includes('#')) return invalid;

  const reference = destination.slice(`perga://${root}/`.length);
  const queryStart = reference.indexOf('?');
  const path = queryStart < 0 ? reference : reference.slice(0, queryStart);
  if (!isReportValuePath(path)) return invalid;
  if (queryStart < 0) return { valid: true, destination, root, path, options: {} };

  const query = reference.slice(queryStart + 1);
  const params = new URLSearchParams(reference.slice(queryStart));
  if (params.size !== query.split('&').length || new Set(params.keys()).size !== params.size) return invalid;
  for (const name of params.keys()) {
    if (name !== 'fmt' && name !== 'sign' && name !== 'tone') return invalid;
  }
  const options = liveValueOptionsSchema.safeParse({
    format: params.get('fmt') ?? undefined,
    sign: params.get('sign') ?? undefined,
    tone: params.get('tone') ?? undefined,
  });
  return options.success ? { valid: true, destination, root, path, options: options.data } : invalid;
}

type ValueProjection = Pick<TemplateViewsProjection, 'data' | 'computed' | 'diagnostics' | 'dataRev' | 'computeRev'
  | 'refs' | 'mounts'>;
type FactMetadata = Readonly<{ updatedAt?: string; source?: string }>;
type ValueProvenance = Readonly<{ kind: 'fact' } & FactMetadata>
  | Readonly<{ kind: 'snapshot'; dataRev: number; computeRev: number }>
  | Readonly<{ kind: 'mount'; mountName: string; sourceTrackId: string; sourceTitle?: string; dataRev?: number;
    source: 'data' | 'val'; computeRev?: number; sourceClosed: boolean; updatedAtMs?: number;
    updatedAt?: string; factSource?: string }>;
type ValueResolution =
  | Readonly<{ status: 'ready'; rawValue: unknown; provenance: ValueProvenance }>
  | Readonly<{ status: 'missing'; message: string }>
  | Readonly<{ status: 'error'; message: string }>;

function hasOwnValue(value: unknown, key: string): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && isSafeReportValueKey(key)
    && (!Array.isArray(value) || /^(?:0|[1-9][0-9]*)$/.test(key)) && Object.hasOwn(value, key);
}

function ownValue(value: unknown, key: string): unknown {
  return hasOwnValue(value, key) ? value[key] : undefined;
}

function nearestFactMetadata(data: unknown, keys: readonly string[]): FactMetadata {
  let updatedAt: string | undefined;
  let source: string | undefined;
  let value = data;
  for (let depth = 0; depth <= keys.length; depth++) {
    const meta = ownValue(value, '_meta');
    const localTime = ownValue(meta, 'updatedAt');
    const localSource = ownValue(meta, 'source');
    if (typeof localTime === 'string') updatedAt = localTime;
    if (typeof localSource === 'string') source = localSource;
    if (depth === keys.length || !hasOwnValue(value, keys[depth])) break;
    value = value[keys[depth]];
  }
  return { updatedAt, source };
}

/** Resolve own JSON properties with fact metadata or the revisions of the computed snapshot. */
export function resolveReportValue(target: ReportValuePath, projection: ValueProjection): ValueResolution {
  const keys = parseReportValuePath(target.path);
  if (keys === null) return { status: 'error', message: 'Invalid live value path.' };
  return resolveReportValueKeys(target, keys, projection);
}

function resolveReportValueKeys(target: ReportValuePath, keys: string[], projection: ValueProjection): ValueResolution {
  const mount = target.root === 'ref' ? projection.mounts?.find(({ name }) => name === keys[0]) : undefined;
  if (mount !== undefined && mount.status !== 'ready') {
    return { status: 'error', message: mount.diagnostic ?? `Mount "${mount.name}" is unavailable.` };
  }
  let value = target.root === 'val' ? projection.computed : target.root === 'ref' ? projection.refs : projection.data;
  for (const key of keys) {
    if (!hasOwnValue(value, key)) {
      if (target.root === 'val') {
        const compute = projection.diagnostics.find(({ view }) => view === '$compute');
        if (compute !== undefined) return { status: 'error', message: compute.message };
        const diagnostics = projection.diagnostics.filter(({ view }) => view === '$template_compute');
        if (diagnostics.length > 0) {
          return { status: 'error', message: diagnostics.map(({ message }) => message).join(' ') };
        }
      }
      return { status: 'missing', message: `Value not found at ${target.root}:${target.path}.` };
    }
    value = value[key];
  }
  let provenance: ValueProvenance;
  if (mount !== undefined) {
    const { updatedAt, source: factSource } = nearestFactMetadata(ownValue(projection.refs, mount.name), keys.slice(1));
    provenance = {
      kind: 'mount', mountName: mount.name, sourceTrackId: mount.sourceTrackId,
      sourceTitle: mount.sourceTitle ?? undefined, dataRev: mount.dataRev ?? undefined,
      source: mount.source, computeRev: mount.computeRev ?? undefined,
      sourceClosed: mount.sourceClosed, updatedAtMs: mount.updatedAtMs ?? undefined,
      updatedAt, factSource,
    };
  } else if (target.root === 'data') {
    provenance = { kind: 'fact', ...nearestFactMetadata(projection.data, keys) };
  } else if (target.root === 'ref') {
    return { status: 'missing', message: `Mount "${keys[0]}" was not found.` };
  } else {
    provenance = { kind: 'snapshot', dataRev: projection.dataRev, computeRev: projection.computeRev };
  }
  return { status: 'ready', rawValue: value, provenance };
}

type FormattedLiveValue = Readonly<{ text: string; tone?: (typeof EDITORIAL_TONES)[number] }>;

/** All live-value surfaces use the same locale, precision and sign conventions. */
export function formatLiveValue(rawValue: unknown, options: LiveValueOptions = {}): FormattedLiveValue {
  const number = typeof rawValue === 'number' && Number.isFinite(rawValue) ? rawValue : undefined;
  const { format, sign, tone } = options;
  const resolvedTone = tone === 'sign'
    ? number === undefined || number === 0 ? 'neutral' : number > 0 ? 'good' : 'bad'
    : tone;
  if (number === undefined) {
    const text = typeof rawValue === 'string' ? rawValue
      : rawValue == null || typeof rawValue === 'number' ? '—' : JSON.stringify(rawValue) ?? '—';
    return { text, tone: resolvedTone };
  }

  const [style, parameter, currencyPrecision] = format?.split(':') ?? [];
  const precision = style === 'currency' ? currencyPrecision : parameter;
  const digits = precision === undefined ? undefined : Number(precision);
  const text = new Intl.NumberFormat('en-US', {
    style: style === 'currency' || style === 'percent' ? style : 'decimal',
    currency: style === 'currency' ? parameter : undefined,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    signDisplay: sign ?? 'auto',
  }).format(Object.is(number, -0) ? 0 : number);
  return { text, tone: resolvedTone };
}

type DeclarativeTableProjection =
  | Readonly<{ status: 'ready'; table: BuiltinTableView }>
  | Readonly<{ status: 'error'; message: string }>;

const declarativeCellSchema = z.preprocess(rejectPrototypeField, tableCellContentSchema);

export function resolveReportValueBinding(binding: string, projection: ValueProjection): ValueResolution {
  const target = parseReportValueBinding(binding);
  return target === null ? { status: 'error', message: 'Invalid live value binding.' }
    : resolveReportValueKeys(target, target.path.split('/'), projection);
}

/** Track fact writes attach provenance to objects. Remove it before checking widget data contracts. */
export function stripFactMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripFactMetadata);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== '_meta')
    .map(([key, child]) => [key, stripFactMetadata(child)]));
}

/** Project the validated widget payload into the existing EditorialTable contract. */
export function projectDeclarativeTable(
  payload: DeclarativeTablePayload, projection: ValueProjection,
): DeclarativeTableProjection {
  const result = resolveReportValueBinding(payload.from, projection);
  if (result.status !== 'ready') return { status: 'error', message: result.message };
  if (!Array.isArray(result.rawValue)) return { status: 'error', message: `Expected an array at ${payload.from}.` };

  const summaryRow: Record<string, TableCell> = {};
  for (const [key, cell] of Object.entries(payload.summary ?? {})) {
    if (typeof cell === 'string') {
      summaryRow[key] = cell;
    } else {
      const value = resolveReportValueBinding(cell.from, projection);
      if (value.status === 'error') return value;
      summaryRow[key] = formatLiveValue(value.status === 'ready' ? value.rawValue : undefined, cell);
    }
  }
  const hasSummary = Object.keys(summaryRow).length > 0;
  // The summary occupies one row in the standard table view.
  const rowLimit = BUILTIN_TABLE_MAX_ROWS - Number(hasSummary);
  const rows: BuiltinTableView['rows'] = [];
  for (const [index, row] of result.rawValue.slice(0, rowLimit).entries()) {
    const cells: Record<string, TableCell> = {};
    for (const column of payload.columns) {
      const raw = ownValue(row, column.key);
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const parsed = declarativeCellSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            status: 'error',
            message: `Invalid table cell at ${payload.from}, row ${index + 1}, column "${column.key}": ${parsed.error.issues[0].message}`,
          };
        }
        const cell = parsed.data;
        if (cell.tone === undefined && column.tone !== undefined && column.tone !== 'sign') cell.tone = column.tone;
        if (cell.markdown === undefined && column.markdown === true) cell.markdown = true;
        cells[column.key] = cell;
      } else {
        const formatted = formatLiveValue(raw, column);
        cells[column.key] = column.markdown === true && typeof raw === 'string'
          ? { ...formatted, markdown: true }
          : formatted;
      }
    }
    rows.push(cells);
  }
  if (hasSummary) rows.push(summaryRow);
  const columns = payload.columns.map(({ key, label, align }) => ({ key, label, align }));
  return { status: 'ready', table: { columns, rows, title: payload.title } };
}
