import { describe, expect, expectTypeOf, it } from 'vitest';
import type { BuiltinListView, BuiltinMetricsView, BuiltinScaleView, BuiltinTableView, EditorialListItem } from '../../../templates/perga-template.js';
import type { input, output } from 'zod';
import { builtinMetricsViewSchema, builtinScaleViewSchema, editorialItemSchema } from './report-editorial.js';
import { builtinListViewSchema, builtinTableViewSchema, widgetBlockPayloadSchema } from './report-widget.js';
import { readTrackReportPayload } from './report.js';

describe('built-in report view payloads', () => {
  const columns = [{ key: 'result', label: 'Result' }];

  it('matches the template authoring types before defaulting omitted fields', () => {
    expectTypeOf<output<typeof builtinMetricsViewSchema>>().toEqualTypeOf<BuiltinMetricsView>();
    expectTypeOf<output<typeof builtinScaleViewSchema>>().toEqualTypeOf<BuiltinScaleView>();
    expectTypeOf<output<typeof builtinTableViewSchema>>().toEqualTypeOf<BuiltinTableView>();
    expectTypeOf<BuiltinTableView>().toExtend<input<typeof builtinTableViewSchema>>();
    expectTypeOf<Omit<input<typeof builtinListViewSchema>, 'items'>>().toEqualTypeOf<Omit<BuiltinListView, 'items'>>();
    expectTypeOf<Omit<input<typeof editorialItemSchema>, 'table' | 'checks'>>()
      .toEqualTypeOf<Omit<EditorialListItem, 'table' | 'checks'>>();
    expectTypeOf<output<typeof editorialItemSchema>['checks']>().toEqualTypeOf<EditorialListItem['checks']>();
    expectTypeOf<BuiltinListView>().toExtend<input<typeof builtinListViewSchema>>();
  });

  it('accepts sparse rows, ignores undeclared row keys of any type, and defaults omitted list status to pending', () => {
    const rawTable = {
      columns,
      rows: [{}, { result: null }, { result: undefined }, { result: 'ok', extra: 123, nested: { ignored: true } }],
    };
    const parsedTable = builtinTableViewSchema.parse(rawTable);
    expect(parsedTable).toEqual({
      columns,
      rows: [{}, { result: null }, { result: undefined }, { result: 'ok' }],
    });
    expect(builtinListViewSchema.parse({ items: [{ id: 'item', title: 'Item', table: rawTable }] }).items[0]?.status)
      .toBe('pending');
  });

  it('preserves long cells in projected tables and nested list tables', () => {
    const text = 'x'.repeat(2049);
    const table = {
      columns,
      rows: [{ result: text }, { result: { text, code: text, tag: text } }],
    };
    const list = { items: [{ id: 'item', title: 'Item', status: 'done', table }] };

    expect(builtinTableViewSchema.safeParse(table)).toMatchObject({ success: true, data: table });
    expect(builtinListViewSchema.safeParse(list)).toMatchObject({ success: true, data: list });
  });

  it.each([
    { columns: [], rows: [] },
    { columns: [...columns, ...columns], rows: [] },
    { columns: [{ key: '__proto__', label: 'Proto' }], rows: [] },
    { columns, rows: [{ result: 123 }] },
    { columns, rows: [{ result: { text: 'Done', check: 'true' } }] },
    { columns, rows: [{ result: { text: 'Done', verdict: 'beat' } }] },
    { metrics: [{ label: 'Old shape' }] },
  ])('rejects malformed tables %#', (value) => {
    expect(builtinTableViewSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    { items: [], metrics: [] },
    { items: [{ id: 'item', title: 'Item', verdict: 'beat' }] },
    { items: [{ id: 'item', title: 'Item', table: { columns: [], rows: [] } }] },
  ])('rejects malformed lists %#', (value) => {
    expect(builtinListViewSchema.safeParse(value).success).toBe(false);
  });

});

describe('widgetBlockPayloadSchema', () => {
  it.each([
    [true, true],
    [false, true],
    ['true', false],
    [1, false],
    [null, false],
  ])('validates declarative table column markdown %j', (markdown, accepted) => {
    const payload = {
      use: 'builtin:table', from: 'val:rows', columns: [{ key: 'name', label: 'Name', markdown }],
    };
    const result = widgetBlockPayloadSchema.safeParse(payload);
    expect(result.success).toBe(accepted);
    if (result.success) expect(result.data).toEqual(payload);
  });

  it.each([
    { use: 'builtin:list' },
    { use: 'builtin:list', from: 'val:results', data: { items: [] } },
    { use: 'builtin:flow', from: 'val:flow' },
    { use: 'builtin:flow', data: null },
    { use: './widgets/chart.html' },
    { use: './widgets/chart.html', from: 'data:results', data: {} },
    { use: './widgets/../chart.html', from: 'val:results' },
    { use: 'builtin:table', from: 'val:table', summary: {} },
    { use: 'builtin:list', data: null },
    { use: 'builtin:list', data: [] },
    { use: 'builtin:list', data: { items: [] }, view: null },
    { use: 'builtin:list', data: { items: [] }, view: 'results' },
    { use: 'builtin:list', data: { items: [], extra: true } },
    { use: 'builtin:list', data: { items: [], title: '\uD800' } },
    { use: 'builtin:list', view: ' \u0085' },
    { use: 'builtin:flow', view: 'other' },
    { use: 'builtin:flow', view: 'flow', data: {} },
    { use: './widgets/chart.html', data: {} },
    { use: './widgets/chart.html', view: 'results', data: null },
    { use: './widgets/../chart.html', view: 'results' },
    { use: 'builtin:metrics', data: { items: [] } },
    { use: 'builtin:metrics', data: { items: [{ label: 'Rate', value: '99%', sparkline: [1, Infinity] }] } },
    { use: 'builtin:scale', data: { points: [{ value: 1 }, { value: 2, extra: 3 }] } },
    { use: 'builtin:scale', data: { points: [{ value: 1 }, { value: 2 }], current: { label: 'Missing' } } },
  ])('rejects invalid bindings and shapes for $use', (payload) => {
    expect(widgetBlockPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it('allows null meters in both bindings and in embedded tables', () => {
    const data = { columns: [{ key: 'x', label: 'X' }], rows: [{ x: { text: 'None', meter: null } }] };
    expect(builtinTableViewSchema.safeParse(data).success).toBe(true);
    expect(widgetBlockPayloadSchema.safeParse({ use: 'builtin:table', data }).success).toBe(true);
    expect(widgetBlockPayloadSchema.safeParse({
      use: 'builtin:list', data: { items: [{ id: 'x', title: 'X', table: data }] },
    }).success).toBe(true);
  });

  it('rejects undeclared fields that Zod skips and allows ignored table row fields', () => {
    const payloads = [
      '{"use":"builtin:list","data":{"items":[]},"__proto__":1}',
      '{"use":"builtin:list","data":{"items":[],"__proto__":1}}',
      '{"use":"builtin:metrics","data":{"items":[{"label":"X","value":"1","__proto__":1}]}}',
      '{"use":"builtin:table","data":{"columns":[{"key":"x","label":"X"}],"rows":[{"x":{"text":"1","__proto__":1}}]}}',
    ];
    for (const payload of payloads) {
      expect(widgetBlockPayloadSchema.safeParse(JSON.parse(payload)).success).toBe(false);
    }
    const ignoredRow = '{"use":"builtin:table","data":{"columns":[{"key":"x","label":"X"}],"rows":[{"x":"1","__proto__":1}]}}';
    expect(widgetBlockPayloadSchema.safeParse(JSON.parse(ignoredRow)).success).toBe(true);
  });

  it('returns narrowed inline data with defaults and declared table columns already projected', () => {
    const table = { columns: [{ key: 'x', label: 'X' }], rows: [{ x: 'done', ignored: 1 }] };
    const payload = widgetBlockPayloadSchema.parse({
      use: 'builtin:list',
      data: { items: [{ id: 'x', title: 'X', table }] },
    });

    if (!('data' in payload) || payload.use !== 'builtin:list') throw new Error('Expected an inline list');
    expect(payload.data.items[0]).toEqual({
      id: 'x', title: 'X', status: 'pending', table: { ...table, rows: [{ x: 'done' }] },
    });
  });

  it('keeps persisted widget data renderable without a read-time byte budget', () => {
    const data = {
      columns: [{ key: 'x', label: 'X' }],
      rows: Array.from({ length: 20 }, () => ({ x: 'x'.repeat(2048) })),
    };
    expect(JSON.stringify(data).length).toBeGreaterThan(32_768);
    const report = readTrackReportPayload({
      blocks: [{ id: 'table', kind: 'widget', payload: { use: 'builtin:table', data } }],
    });
    expect(report?.blocks).toEqual([{ id: 'table', kind: 'widget', payload: { use: 'builtin:table', data } }]);
  });

  it('counts metrics text in Unicode code points and accepts live widget bindings', () => {
    const metrics = (label: string) => ({ use: 'builtin:metrics', data: { items: [{ label, value: '1' }] } });
    expect(widgetBlockPayloadSchema.safeParse(metrics('😀'.repeat(120))).success).toBe(true);
    expect(widgetBlockPayloadSchema.safeParse(metrics('😀'.repeat(121))).success).toBe(false);
    for (const use of ['builtin:metrics', 'builtin:scale', './widgets/results.HTML']) {
      expect(widgetBlockPayloadSchema.safeParse({ use, from: 'val:result' }).success).toBe(true);
    }
  });
});
