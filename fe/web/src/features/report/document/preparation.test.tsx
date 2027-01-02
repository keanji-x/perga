import { cleanup,fireEvent,render,screen } from '@testing-library/react';
import { afterEach,expect,it,vi } from 'vitest';
import type { ReportDocumentDto } from "../../../../../core/api/perga-v1.ts";
import { reportDocumentReferenceRepository } from '../../../../../core/domain/report-references.ts';
import { deriveReportOutline,readReportDocument,trackReportLinkUrl,type TrackReport } from '../../../../../core/domain/report.ts';
import * as markdown from '../../../../../core/markdown/public.ts';
import { PreparedProseBlock } from './content.tsx';
import { createReportPreparationCache,prepareProse,prepareReportDocument } from './preparation.ts';
import { ReportDocument } from './public.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function document(markdown = '# Stored report\n\nEvidence.'): ReportDocumentDto {
  return { pinnedMarkdown: '', pinnedRev: 0, docRev: 1, summary: '', leadingComment: '', blocks: [
    { id: 'one', kind: 'prose', rev: 1, markdown, payload: null },
  ] };
}

it('reuses immutable document identity and keeps router caches independent', async () => {
  const first = createReportPreparationCache(); const second = createReportPreparationCache();
  const report = document(); const signal = new AbortController().signal;
  const source = first.documentSource(report);
  const value = await first.prepare(source, prepareReportDocument, signal);
  expect(first.documentSource(report)).toBe(source);
  expect(await first.prepare(source, prepareReportDocument, signal)).toBe(value);
  expect(await second.prepare(second.documentSource(report), prepareReportDocument, signal)).not.toBe(value);
  const changed = document('# New report\n\nNew body.');
  expect(await first.prepare(first.documentSource(changed), prepareReportDocument, signal)).not.toBe(value);
  expect(first.peek(source)).toBe(value);
});

it('shares syntax without merging distinct block anchors or changing core metadata policy', () => {
  const source = '# Shared heading\n\n[Issue](https://github.com/example/project/issues/1).';
  const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'one', kind: 'prose', payload: { markdown: source } },
    { id: 'two', kind: 'prose', payload: { markdown: source } },
  ] };
  const prepared = prepareReportDocument(report);
  expect(prepared.outline).toEqual(deriveReportOutline(report.blocks));
  expect(prepared.referenceRepository).toEqual(reportDocumentReferenceRepository(report));
  render(<ReportDocument report={report} preparation={prepared} empty={null} />);
  const headings = screen.getAllByRole('heading', { name: 'Shared heading' });
  expect(headings.map(heading => heading.id)).toEqual(prepared.outline.map(item => item.blockId));
  expect(new Set(headings.map(heading => heading.id)).size).toBe(2);
});

it('parses each exact report source once without reparsing excerpt slices', () => {
  const parse = vi.spyOn(markdown, 'parse');
  const source = '# Heading\n\nVisible **body**.';
  const prepared = prepareReportDocument({ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'one', kind: 'prose', payload: { markdown: source } },
    { id: 'two', kind: 'prose', payload: { markdown: source } },
  ] });
  expect(parse.mock.calls.map(([text]) => text)).toEqual([source]);
  expect(prepared.outline.map(item => item.excerpt)).toEqual(['Visible body.', 'Visible body.']);
});

it('preserves empty and legacy report handling and fail-soft raw rendering', () => {
  const empty = prepareReportDocument(null); expect(empty.kind).toBe('empty');
  const legacy: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: 'Summary only.', body: '', blocks: null };
  const prepared = prepareReportDocument(legacy);
  expect(prepared.kind).toBe('legacy');
  render(<ReportDocument report={legacy} preparation={prepared} empty={<p>Empty</p>} />);
  expect(screen.getByText('Summary only.')).toBeTruthy(); cleanup();
  const failed = prepareProse('<script>text only</script>', null, () => ({
    status: 'failed', error: { kind: 'markdown-parse', message: 'fixture failure', diagnostics: [] },
  }));
  const view = render(<PreparedProseBlock prepared={failed} />);
  expect(view.container.querySelector('pre')?.textContent).toBe('<script>text only</script>');
  expect(view.container.querySelector('script')).toBeNull();
});

it('retains current callbacks and file admission when prepared syntax is reused', () => {
  const prepared = prepareProse(`[Track](${trackReportLinkUrl('other')}#target) and [File](/allowed/info.md)`, null);
  const oldTargets: unknown[] = []; const currentTargets: unknown[] = [];
  const view = render(<PreparedProseBlock prepared={prepared} fileRoot="/allowed"
    onOpenLink={target => oldTargets.push(target)} onOpenFileLink={target => oldTargets.push(target)} />);
  expect(screen.getByRole('button', { name: 'File' }).getAttribute('title')).toBe('info.md');
  view.rerender(<PreparedProseBlock prepared={prepared} fileRoot="/denied"
    onOpenLink={target => currentTargets.push(target)} onOpenFileLink={target => currentTargets.push(target)} />);
  expect(screen.getByRole('button', { name: 'File' }).getAttribute('title')).toBe('/allowed/info.md');
  fireEvent.click(screen.getByRole('button', { name: 'Track' }));
  expect(oldTargets).toEqual([]); expect(currentTargets).toEqual([{ trackId: 'other', blockId: 'target' }]);
  view.rerender(<PreparedProseBlock prepared={prepared} fileRoot="/allowed"
    onOpenLink={target => currentTargets.push(target)} onOpenFileLink={target => currentTargets.push(target)} />);
  fireEvent.click(screen.getByRole('button', { name: 'File' }));
  expect(currentTargets.at(-1)).toEqual({ path: 'info.md' });
});

it('rejects a preparation supplied for another report identity', () => {
  const one = readReportDocument(document()); const other = readReportDocument(document('# Other'));
  expect(() => render(<ReportDocument report={other} preparation={prepareReportDocument(one)} empty={null} />))
    .toThrow('Report preparation does not match the displayed report');
});

it('decodes stable report sources and peeks without preparing Markdown', async () => {
  const parse = vi.spyOn(markdown, 'parse');
  const cache = createReportPreparationCache(); const wire = document();
  const source = cache.documentSource(wire);
  expect(source.report).toEqual(readReportDocument(wire));
  expect(cache.documentSource(wire)).toBe(source);
  expect(cache.peek(source)).toBeUndefined();
  expect(parse).not.toHaveBeenCalled();
  const execute = vi.fn((report: TrackReport | null) => structuredClone(prepareReportDocument(report)));
  const prepared = await cache.prepare(source, execute, new AbortController().signal);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(prepared.report).not.toBe(source.report);
  expect(cache.peek(source)).toBe(prepared);
  expect(cache.peek(source)).toBe(prepared);
  expect(await cache.prepare(source, execute, new AbortController().signal)).toBe(prepared);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('does not execute empty inputs, pre-aborted leases or retain aborted results and failures', async () => {
  const cache = createReportPreparationCache();
  const execute = vi.fn(prepareReportDocument);
  const empty = cache.documentSource({ ...document(), blocks: [] }); const invalid = cache.documentSource({ ...document(), blocks: [] });
  expect(await cache.prepare(empty, execute, new AbortController().signal)).toBe(cache.peek(empty));
  expect(await cache.prepare(invalid, execute, new AbortController().signal)).toBe(cache.peek(invalid));
  expect(execute).not.toHaveBeenCalled();
  const source = cache.documentSource(document());
  const controller = new AbortController(); controller.abort();
  await expect(cache.prepare(source, execute, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(execute).not.toHaveBeenCalled();
  let resolve!: (value: ReturnType<typeof prepareReportDocument>) => void;
  const pending = new Promise<ReturnType<typeof prepareReportDocument>>(done => { resolve = done; });
  const active = new AbortController(); const result = cache.prepare(source, () => pending, active.signal);
  active.abort(); resolve(prepareReportDocument(source.report));
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.peek(source)).toBeUndefined();
  const failed = new Error('Execution failed');
  await expect(cache.prepare(source, () => { throw failed; }, new AbortController().signal)).rejects.toBe(failed);
  expect(cache.peek(source)).toBeUndefined();
});
