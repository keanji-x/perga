import { expect, it } from 'vitest';
import { isWellFormed } from './report-editorial.js';
import { widgetBlockPayloadSchema } from './report-widget.js';
import {
  builtinMemoryViewSchema,
  filterMemoryEntries,
  formatMemoryDate,
  formatMemoryQuoteHeading,
  isTrackSourceId,
  repeatsSummary,
  shortenTrackSourceId,
} from './report-memory.js';

const entry = Object.freeze({
  ref: 'area/release',
  title: 'Release checks',
  summary: 'Review the runbook.',
  sources: Object.freeze(['trk_release_e21891f18ced']),
  body: 'Run the smoke tests.',
  updatedAtMs: new Date(2026, 10, 24, 12).getTime(),
});

it('decodes complete Memory projections without capping the entries or bodies', () => {
  const body = 'A full paragraph. '.repeat(1000);
  const entries = Array.from({ length: 1001 }, (_, index) => ({ ...entry, ref: `area/review-${index}`, body }));
  expect(builtinMemoryViewSchema.parse({ kind: 'topics', entries }).entries).toEqual(entries);
  expect(builtinMemoryViewSchema.parse({ kind: 'pinned', entries: [{ ...entry, tags: ['legacy'] }] }).entries).toEqual([entry]);
  expect(builtinMemoryViewSchema.safeParse({ kind: 'pinned', entries: [{ ...entry, body: 1 }] }).success).toBe(false);
});

it('accepts only the two Memory widget bindings', () => {
  const widget = { use: 'builtin:memory', from: 'val:pinned' };
  expect(widgetBlockPayloadSchema.safeParse(widget).success).toBe(true);
  expect(widgetBlockPayloadSchema.safeParse({ ...widget, from: 'val:topics' }).success).toBe(true);
  expect(widgetBlockPayloadSchema.safeParse({ ...widget, from: 'data:pinned' }).success).toBe(false);
  expect(widgetBlockPayloadSchema.safeParse({ use: widget.use, data: { entries: [] } }).success).toBe(false);
  expect(widgetBlockPayloadSchema.safeParse({ use: widget.use, from: 'val:notes', columns: [] }).success).toBe(false);
});

it('detects repeated opening summaries after Markdown comments or heading markers', () => {
  expect(repeatsSummary(entry)).toBe(false);
  expect(repeatsSummary({ ...entry, body: '<!-- note -->\r\n## Review  the runbook.\r\nMore details.' })).toBe(true);
});

it('compacts the quote title and retains the full 64-character Memory key', () => {
  const ref = `global/${'k'.repeat(64)}`;
  expect(formatMemoryQuoteHeading({ title: 'T'.repeat(80), ref })).toBe(`${'T'.repeat(35)}… · ${ref}`);
  expect(formatMemoryQuoteHeading({ title: ' Release\n  checks ', ref })).toBe(`Release checks · ${ref}`);
  expect(formatMemoryQuoteHeading({ title: ' \t ', ref })).toBe(ref);
});

it('keeps a boundary emoji intact alongside the full Memory ref', () => {
  const ref = `global/${'k'.repeat(64)}`;
  const prefix = 'T'.repeat(34);
  const heading = formatMemoryQuoteHeading({ title: `${prefix}😀 extra title`, ref });
  expect(isWellFormed(heading)).toBe(true);
  expect(heading).toBe(`${prefix}😀… · ${ref}`);
});

it('formats local dates and identifies Track sources', () => {
  expect(formatMemoryDate(entry.updatedAtMs)).toBe('2026-11-24');
  expect(formatMemoryDate(9e15)).toBeNull();
  expect(isTrackSourceId(entry.sources[0])).toBe(true);
  expect(shortenTrackSourceId(entry.sources[0])).toBe('trk_release_…8ced');
  expect(shortenTrackSourceId('trk_short')).toBe('trk_short');
  expect(isTrackSourceId('trk_')).toBe(false);
  expect(isTrackSourceId('Review handbook')).toBe(false);
});

it('filters by title, ref, and summary without searching bodies or sources', () => {
  const parsed = builtinMemoryViewSchema.parse({ kind: 'topics', entries: [entry] }).entries;
  for (const query of [' release CHECKS ', 'area/release', 'runbook', ' ']) {
    expect(filterMemoryEntries(parsed, query)).toEqual(parsed);
  }
  expect(filterMemoryEntries(parsed, 'smoke tests')).toEqual([]);
  expect(filterMemoryEntries(parsed, 'trk_release')).toEqual([]);
});
