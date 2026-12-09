/// <reference types="vite/client" />

import { describe, expect, it } from 'vitest';
import fixture from '../../../docs/schemas/live-report-conformance.json?raw';
import { builtinTableViewSchema } from './report-editorial.js';
import { parseMessageWithRefs, parsePergaRef } from './perga-ref.js';
import { parseReportLink } from './report.js';
import { parseReportSourceLink } from './report-source.js';
import { formatLiveValue, parseReportValueLink, projectDeclarativeTable, resolveReportValue, resolveReportValueBinding } from './report-value.js';
import { parseReportValueBinding, parseReportValuePath } from './report-value-syntax.js';
import { templateViewsProjectionSchema, widgetBlockPayloadSchema } from './report-widget.js';

type PathCase = { path: string; valid: boolean };
// Read the wire JSON directly so literal __proto__ fields remain own properties.
const conformance = JSON.parse(fixture) as {
  readablePaths: PathCase[];
  writablePaths: PathCase[];
  declarativeTables: Array<{ payload: unknown; valid: boolean }>;
  tableCells: Array<{ cell: unknown; valid: boolean }>;
};

describe('shared Live Report conformance', () => {
  it.each(conformance.readablePaths)('checks readable path $path', ({ path, valid }) => {
    expect(parseReportValuePath(path)).toEqual(valid ? path.split('/') : null);
    expect(parseReportValueBinding(`data:${path}`)).toEqual(valid ? { root: 'data', path } : null);
    expect(parseReportValueLink(`perga://data/${path}`)?.valid).toBe(valid);
    expect(parseReportValueBinding(`ref:${path}`)).toEqual(valid ? { root: 'ref', path } : null);
    expect(parseReportValueLink(`perga://ref/${path}`)?.valid).toBe(valid);
  });

  it.each(conformance.writablePaths)('checks writable path $path', ({ path, valid }) => {
    expect(parseReportValuePath(path, true)).toEqual(valid ? path.split('/') : null);
  });

  it.each(conformance.declarativeTables)('checks declarative table %#', ({ payload, valid }) => {
    expect(widgetBlockPayloadSchema.safeParse(payload).success).toBe(valid);
  });

  it.each(conformance.tableCells)('checks editorial and projected table cell %#', ({ cell, valid }) => {
    const columns = [{ key: 'last', label: 'Last' }];
    const rows = [{ last: cell }];
    expect(builtinTableViewSchema.safeParse({ columns, rows }).success).toBe(valid);
    const payload = parseTable({ use: 'builtin:table', from: 'val:quotes/BRK.B/history', columns });
    const projection = templateViewsProjectionSchema.parse({ computed: { quotes: { 'BRK.B': { history: rows } } } });
    expect(projectDeclarativeTable(payload, projection).status).toBe(valid ? 'ready' : 'error');
  });
});

describe('parseReportValueLink', () => {
  it('parses same-track facts and computed values with standard encoded query parameters', () => {
    const destination = 'perga://val/byId/tick-er/pnl_pct?fmt=percent%3A2&sign=always&tone=sign';
    expect(parseReportValueLink(destination)).toEqual({
      valid: true, destination, root: 'val', path: 'byId/tick-er/pnl_pct',
      options: { format: 'percent:2', sign: 'always', tone: 'sign' },
    });
    expect(parseReportValueLink('perga://data/holdings/0/shares')).toMatchObject({
      valid: true, root: 'data', path: 'holdings/0/shares', options: {},
    });
  });

  it.each([
    'perga://val/',
    'perga://data/a/../b',
    'perga://data/holdings//0',
    'perga://data/holdings[0]',
    'perga://data/holdings/%5F%5Fproto%5F%5F',
    'perga://data/__proto__/value',
    'perga://val/holdings/prototype/value',
    'perga://val/holdings/constructor',
    'perga://val/a#b',
    'perga://val/a?fmt=number#b',
    'perga://val/a?fmt=number:7',
    'perga://val/a?fmt=currency:usd',
    'perga://val/a?fmt=currency:USD:01',
    'perga://val/a?fmt=number%0A',
    'perga://val/a?sign=+',
    'perga://val/a?tone=red',
    'perga://val/a?format=number',
    'perga://val/a?fmt=number&fmt=percent',
    'perga://val/a?fmt=number&',
    'perga://val/a??fmt=number',
    'perga://val/a?',
  ])('keeps malformed live references visible (%s)', (destination) => {
    expect(parseReportValueLink(destination)).toEqual({ valid: false, destination });
  });

  it('is independent of Track, conversation, and source links', () => {
    expect(parseReportValueLink('perga://track/trk_test')).toBeNull();
    expect(parseReportValueLink('perga://track/trk_test#flow:review')).toBeNull();
    expect(parseReportValueLink('perga://session/ses_1')).toBeNull();
    expect(parseReportValueLink('perga://source/src_0123abcd#q1')).toBeNull();
    expect(parseReportValueLink('https://example.test/data/value')).toBeNull();
    expect(parseReportLink('perga://val/total')).toBeNull();
    expect(parseReportSourceLink('perga://data/total')).toBeNull();
  });

  it.each(['perga://val/total?fmt=number', 'perga://data/holdings/0/shares'])('keeps %s out of Composer references', (destination) => {
    expect(parseReportValueLink(destination)?.valid).toBe(true);
    expect(parsePergaRef(destination)).toBeNull();
    const quote = `> [Value](${destination}) "42"\n\nReview this value.`;
    expect(parseMessageWithRefs(quote)).toEqual({ refs: [], body: quote });
  });
});

describe('resolveReportValue', () => {
  it('resolves mounted facts with source revisions and the nearest metadata', () => {
    const projection = templateViewsProjectionSchema.parse({
      refs: { market: { '0700.HK': { last: 42, _meta: { source: 'quote feed', updatedAt: 'now' } } } },
      sourceTrackIds: ['hub'],
      mounts: [{ name: 'market', sourceTrackId: 'hub', source: 'data', status: 'ready', sourceTitle: 'Quotes',
        sourceClosed: true, dataRev: 3, updatedAtMs: 42 }],
    });
    expect(resolveReportValue({ root: 'ref', path: 'market/0700.HK/last' }, projection)).toEqual({
      status: 'ready', rawValue: 42,
      provenance: { kind: 'mount', mountName: 'market', sourceTrackId: 'hub', sourceTitle: 'Quotes', sourceClosed: true,
        dataRev: 3, updatedAtMs: 42, updatedAt: 'now', source: 'data', factSource: 'quote feed' },
    });
  });

  it('returns the publisher compute revision for a derived mount', () => {
    const projection = templateViewsProjectionSchema.parse({
      refs: { portfolio: 925 },
      mounts: [{ name: 'portfolio', sourceTrackId: 'portfolio', source: 'val', status: 'ready',
        sourceClosed: false, dataRev: 3, computeRev: 7 }],
    });
    expect(resolveReportValue({ root: 'ref', path: 'portfolio' }, projection)).toMatchObject({
      status: 'ready', rawValue: 925, provenance: { kind: 'mount', source: 'val', dataRev: 3, computeRev: 7 },
    });
  });

  it.each(['missing_track', 'missing_path', 'error'])('surfaces mount status %s as a diagnostic', (status) => {
    const projection = templateViewsProjectionSchema.parse({
      refs: {}, mounts: [{ name: 'market', sourceTrackId: 'hub', source: 'data', status, sourceClosed: false,
        diagnostic: 'Unavailable source facts.' }],
    });
    expect(resolveReportValue({ root: 'ref', path: 'market/price' }, projection)).toEqual({
      status: 'error', message: 'Unavailable source facts.',
    });
  });

  it('resolves dotted keys verbatim and uses each quote’s own provenance', () => {
    const projection = templateViewsProjectionSchema.parse({
      data: { quotes: {
        '0700.HK': { last: 541, _meta: { source: 'Hong Kong' } },
        '600519.SH': { last: 1420, _meta: { source: 'Shanghai' } },
        'BRK.B': { last: 500, _meta: { source: 'New York' } },
      } },
    });
    expect(resolveReportValue({ root: 'data', path: 'quotes/0700.HK/last' }, projection))
      .toMatchObject({ rawValue: 541, provenance: { source: 'Hong Kong' } });
    expect(resolveReportValue({ root: 'data', path: 'quotes/600519.SH/last' }, projection))
      .toMatchObject({ rawValue: 1420, provenance: { source: 'Shanghai' } });
    expect(resolveReportValue({ root: 'data', path: 'quotes/BRK.B/last' }, projection))
      .toMatchObject({ rawValue: 500, provenance: { source: 'New York' } });
    expect(resolveReportValue({ root: 'data', path: 'quotes.BRK.B.last' }, projection).status).toBe('missing');
  });

  it('uses nearest metadata for facts and snapshot revisions for computed values with the same path', () => {
    const projection = templateViewsProjectionSchema.parse({
      dataRev: 12, computeRev: 3,
      data: {
        _meta: { updatedAt: '2026-12-01T00:00:00Z', source: 'root' },
        quotes: {
          _meta: { updatedAt: '2026-12-02T00:00:00Z', source: 'quote feed' },
          items: [{ price: 10, _meta: { source: 'exchanges' } }],
        },
      },
      computed: { quotes: { items: [{ price: 20, _meta: { source: 'ignored' } }] } },
    });
    expect(resolveReportValue({ root: 'val', path: 'quotes/items/0/price' }, projection)).toEqual({
      status: 'ready', rawValue: 20,
      provenance: { kind: 'snapshot', dataRev: 12, computeRev: 3 },
    });
    expect(resolveReportValue({ root: 'data', path: 'quotes/items/0/price' }, projection)).toEqual({
      status: 'ready', rawValue: 10,
      provenance: { kind: 'fact', updatedAt: '2026-12-02T00:00:00Z', source: 'exchanges' },
    });
  });

  it('rejects forbidden, inherited, missing and non-index array properties', () => {
    const row: unknown = Object.assign(Object.create({ inherited: 2 }), { own: null, blank: undefined });
    const projection = templateViewsProjectionSchema.parse({ data: { rows: [row] } });
    for (const path of ['rows/length', 'rows/01/own', 'rows/2', 'rows/0/inherited']) {
      expect(resolveReportValue({ root: 'data', path }, projection).status).toBe('missing');
    }
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(resolveReportValue({ root: 'data', path: `rows/0/${key}` }, projection).status).toBe('error');
    }
    expect(resolveReportValue({ root: 'data', path: 'rows/0/own' }, projection)).toMatchObject({ status: 'ready', rawValue: null });
    expect(resolveReportValue({ root: 'data', path: 'rows/0/blank' }, projection)).toMatchObject({ status: 'ready', rawValue: undefined });
  });

  it.each(['$compute', '$template_compute'])('reports %s errors only for missing computed values', (view) => {
    const projection = templateViewsProjectionSchema.parse({
      data: { price: 23 },
      computed: { templateValue: 42 },
      diagnostics: [{ view, message: 'Quote calculation failed.' }],
    });
    expect(resolveReportValueBinding('val:templateValue', projection)).toMatchObject({ status: 'ready', rawValue: 42 });
    expect(resolveReportValue({ root: 'val', path: 'total' }, projection)).toEqual({
      status: 'error', message: 'Quote calculation failed.',
    });
    expect(resolveReportValue({ root: 'data', path: 'price' }, projection)).toMatchObject({
      status: 'ready', rawValue: 23,
    });
  });
});

describe('formatLiveValue', () => {
  it('uses locale grouping, fixed precision when requested, and explicit signs', () => {
    expect(formatLiveValue(1250, { format: 'currency:USD' }).text).toBe('$1,250.00');
    expect(formatLiveValue(1250, { format: 'currency:JPY:0' }).text).toBe('¥1,250');
    expect(formatLiveValue(0.1256, { format: 'percent:1', sign: 'always', tone: 'sign' }))
      .toEqual({ text: '+12.6%', tone: 'good' });
    expect(formatLiveValue(-1234.5, { format: 'number:2', sign: 'auto', tone: 'sign' }))
      .toEqual({ text: '-1,234.50', tone: 'bad' });
    expect(formatLiveValue(2.1, { format: 'number:6', tone: 'accent' })).toEqual({ text: '2.100000', tone: 'accent' });
    expect(formatLiveValue(0, { format: 'percent:0', tone: 'sign' })).toEqual({ text: '0%', tone: 'neutral' });
  });

  it('keeps non-numeric values literal and handles nullish values', () => {
    expect(formatLiveValue('123', { format: 'currency:USD', tone: 'sign' })).toEqual({ text: '123', tone: 'neutral' });
    expect(formatLiveValue(false).text).toBe('false');
    expect(formatLiveValue({ id: 'abc' }).text).toBe('{"id":"abc"}');
    expect(formatLiveValue(null, { tone: 'sign' })).toEqual({ text: '—', tone: 'neutral' });
    expect(formatLiveValue(undefined, { tone: 'warn' })).toEqual({ text: '—', tone: 'warn' });
  });
});

function parseTable(value: unknown) {
  const payload = widgetBlockPayloadSchema.parse(value);
  if (!('columns' in payload)) throw new Error('Expected a declarative table');
  return payload;
}

it('resolves a former template view name as a single val binding', () => {
  const key = 'a'.repeat(248) + '.FY1';
  const binding = `val:${key}`;
  const projection = templateViewsProjectionSchema.parse({ computed: { [key]: { items: [] } } });
  expect(widgetBlockPayloadSchema.safeParse({ use: 'builtin:list', from: binding }).success).toBe(true);
  expect(resolveReportValueBinding(binding, projection)).toMatchObject({ status: 'ready', rawValue: { items: [] } });
  expect(widgetBlockPayloadSchema.safeParse({ use: 'builtin:list', from: `${binding}x` }).success).toBe(false);
});

describe('declarative table', () => {
  it('binds mounted rows and summary values or shows the mount diagnostic', () => {
    const payload = parseTable({
      use: 'builtin:table', from: 'ref:market/rows', columns: [{ key: 'price', label: 'Price' }],
      summary: { price: { from: 'ref:market/total', format: 'number:0' } },
    });
    const mount = { name: 'market', sourceTrackId: 'hub', source: 'data', status: 'ready', sourceClosed: false };
    const projection = templateViewsProjectionSchema.parse({
      refs: { market: { rows: [{ price: 24 }, { price: 18 }], total: 42 } }, mounts: [mount],
    });
    expect(projectDeclarativeTable(payload, projection)).toMatchObject({
      status: 'ready', table: { rows: [{ price: { text: '24' } }, { price: { text: '18' } }, { price: { text: '42' } }] },
    });
    const missing = templateViewsProjectionSchema.parse({
      refs: {}, mounts: [{ ...mount, status: 'missing_track', diagnostic: 'The source was deleted.' }],
    });
    expect(projectDeclarativeTable(payload, missing)).toEqual({ status: 'error', message: 'The source was deleted.' });
  });

  it('validates exclusive bindings and strict display options while accepting direct object bindings', () => {
    const valid = { use: 'builtin:table', from: 'data:holdings', columns: [{ key: 'value', label: 'Value' }] };
    expect(widgetBlockPayloadSchema.parse(valid)).toEqual(valid);
    expect(widgetBlockPayloadSchema.parse({ use: 'builtin:table', from: 'val:values' })).toEqual({ use: 'builtin:table', from: 'val:values' });
    for (const invalid of [
      { ...valid, view: 'values' },
      { ...valid, use: 'builtin:list' },
      { ...valid, from: 'data:a/constructor' },
      { ...valid, from: `data:${'a'.repeat(252)}` },
      { ...valid, columns: [] },
      { ...valid, columns: [...valid.columns, ...valid.columns] },
      { ...valid, columns: [{ key: 'prototype', label: 'Value' }] },
      { ...valid, columns: [{ key: '  ', label: 'Value' }] },
      { ...valid, columns: [{ key: 'value', label: 'x'.repeat(2049) }] },
      { ...valid, columns: [{ ...valid.columns[0], format: 'number:9' }] },
      { ...valid, columns: [{ ...valid.columns[0], tone: 'cyan' }] },
      { ...valid, columns: [{ ...valid.columns[0], align: 'middle' }] },
      { ...valid, summary: null },
      { ...valid, summary: { unknown: 'Total' } },
      { ...valid, summary: { ['__proto__']: 'Total' } },
      { ...valid, summary: { value: { from: 'total' } } },
      { ...valid, summary: { value: { from: 'val:total', extra: true } } },
    ]) {
      expect(widgetBlockPayloadSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });

  it('projects ordered columns, formatted own cells and a mixed summary into the native table contract', () => {
    const payload = parseTable({
      use: 'builtin:table', from: 'val:positions', title: 'Positions',
      columns: [
        { key: 'id', label: 'Ticker' },
        { key: 'price', label: 'Price', format: 'currency:USD', align: 'right' },
        { key: 'pnl', label: 'PnL', format: 'percent:1', sign: 'always', tone: 'sign' },
      ],
      summary: { id: 'Total', pnl: { from: 'data:portfolio/result', format: 'percent:1', tone: 'sign' } },
    });
    const projection = templateViewsProjectionSchema.parse({
      data: { portfolio: { result: -0.015 } },
      computed: { positions: [{ id: 'NVDA', price: 142.8, pnl: 0.04, ignored: true }, { id: 'AAPL', price: null }] },
    });
    const result = projectDeclarativeTable(payload, projection);
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') throw new Error(result.message);
    expect(builtinTableViewSchema.parse(result.table)).toEqual({
      title: 'Positions',
      columns: [
        { key: 'id', label: 'Ticker' },
        { key: 'price', label: 'Price', align: 'right' },
        { key: 'pnl', label: 'PnL' },
      ],
      rows: [
        { id: { text: 'NVDA' }, price: { text: '$142.80' }, pnl: { text: '+4.0%', tone: 'good' } },
        { id: { text: 'AAPL' }, price: { text: '—' }, pnl: { text: '—', tone: 'neutral' } },
        { id: 'Total', pnl: { text: '-1.5%', tone: 'bad' } },
      ],
    });
  });

  it('bounds table rows, preserves the summary, and reports invalid source data', () => {
    const payload = parseTable({
      use: 'builtin:table', from: 'data:positions', columns: [{ key: 'id', label: 'ID' }], summary: { id: 'Total' },
    });
    const rows = Array.from({ length: 101 }, (_, id) => ({ id }));
    const result = projectDeclarativeTable(payload, templateViewsProjectionSchema.parse({ data: { positions: rows } }));
    if (result.status !== 'ready') throw new Error(result.message);
    expect(result.table.rows).toHaveLength(100);
    expect(result.table.rows.at(-1)).toEqual({ id: 'Total' });
    expect(projectDeclarativeTable(payload, templateViewsProjectionSchema.parse({ data: { positions: {} } })))
      .toEqual({ status: 'error', message: 'Expected an array at data:positions.' });
  });

  it('passes through rich cells and honors explicit and inherited tones', () => {
    const payload = parseTable({
      use: 'builtin:table', from: 'val:rows', columns: [
        { key: 'rating', label: 'Rating', tone: 'warn' },
        { key: 'progress', label: 'Progress', tone: 'sign' },
      ],
    });
    const richCell = { text: 'Undervalued', tone: 'good', tag: 'Buy', code: 'NVDA', check: true, markdown: true, meter: 0.75 };
    const projection = templateViewsProjectionSchema.parse({ computed: { rows: [
      { rating: richCell, progress: { text: 'Complete', meter: 1 } },
      { rating: { text: 'Review' }, progress: { text: 'Pending', meter: null } },
    ] } });
    const result = projectDeclarativeTable(payload, projection);
    if (result.status !== 'ready') throw new Error(result.message);
    expect(result.table.rows).toStrictEqual([
      { rating: richCell, progress: { text: 'Complete', meter: 1 } },
      { rating: { text: 'Review', tone: 'warn' }, progress: { text: 'Pending', meter: null } },
    ]);
  });

  it('applies column markdown to strings and rich cells while preserving explicit false and the summary', () => {
    const payload = parseTable({
      use: 'builtin:table', from: 'data:rows', columns: [{ key: 'name', label: 'Name', markdown: true }],
      summary: { name: { from: 'data:total' } },
    });
    const projection = templateViewsProjectionSchema.parse({ data: { rows: [
      { name: '**NVDA**' }, { name: null }, {}, { name: ['**Array**'] },
      { name: { text: '**Review**' } }, { name: { text: '**Literal**', markdown: false } },
    ], total: '**Total**' } });
    const result = projectDeclarativeTable(payload, projection);
    if (result.status !== 'ready') throw new Error(result.message);
    expect(result.table.rows).toStrictEqual([
      { name: { text: '**NVDA**', tone: undefined, markdown: true } },
      { name: { text: '—', tone: undefined } },
      { name: { text: '—', tone: undefined } },
      { name: { text: '["**Array**"]', tone: undefined } },
      { name: { text: '**Review**', markdown: true } },
      { name: { text: '**Literal**', markdown: false } },
      { name: { text: '**Total**', tone: undefined } },
    ]);
  });

  it.each([
    { value: 12 },
    { text: 'Buy', value: 12 },
    { text: 'Buy', markdown: 'true' },
    { text: 'Buy', meter: 1.1 },
    { text: 'Buy', ['__proto__']: { tone: 'good' } },
  ])('reports the row and column for an invalid rich cell %#', (rating) => {
    const payload = parseTable({
      use: 'builtin:table', from: 'val:rows', columns: [{ key: 'rating', label: 'Rating' }],
    });
    const projection = templateViewsProjectionSchema.parse({ computed: { rows: [{ rating: 'Hold' }, { rating }] } });
    const result = projectDeclarativeTable(payload, projection);
    if (result.status !== 'error') throw new Error('Expected an invalid table cell diagnostic');
    expect(result.message).toContain('row 2, column "rating"');
  });

  it('reports compute diagnostics for a derived array or summary binding', () => {
    const projection = templateViewsProjectionSchema.parse({
      data: { positions: [] }, diagnostics: [{ view: '$compute', message: 'Bad compute result' }],
    });
    const payload = parseTable({ use: 'builtin:table', from: 'data:positions', columns: [{ key: 'id', label: 'ID' }] });
    expect(projectDeclarativeTable(payload, projection)).toMatchObject({ status: 'ready', table: { rows: [] } });
    const error = { status: 'error', message: 'Bad compute result' };
    expect(projectDeclarativeTable({ ...payload, from: 'val:positions' }, projection)).toEqual(error);
    expect(projectDeclarativeTable({ ...payload, summary: { id: { from: 'val:total' } } }, projection)).toEqual(error);
  });
});
