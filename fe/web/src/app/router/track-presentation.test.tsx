import { useLayoutEffect, type ReactNode } from 'react';
import { act,cleanup,renderHook,screen,waitFor } from '@testing-library/react';
import { afterEach,expect,it,vi } from 'vitest';
import type { TrackAggregateSnapshotDto } from "../../../../core/api/perga-v1.ts";
import type { ApiRequest,ApiTransportResponse } from '../../../../core/api/types.ts';
import type { TrackReport } from '../../../../core/domain/report.ts';
import * as markdown from '../../../../core/markdown/public.ts';
import { prepareReportDocument,type PreparedReport,type ReportPreparationPort } from '../../features/report/document/preparation.ts';
import { TrackViewProvider, useTrackViews } from './track-view-state.tsx';
import { useTrackReportPresentation } from './track-report-presentation.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { createReadReceiptsKernel } from '../providers/read-receipts-fixture.tsx';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureSession,fixtureReport,fixtureSnapshot,fixtureTrack } from './session-contract-fixture.ts';

const SOURCE = '# Staged report\n\nCurrent **evidence** and report content.';
function setup(prepareReport: ReportPreparationPort = prepareReportDocument, initial = '/track/daily', reply?: (request: ApiRequest) => ApiTransportResponse | undefined | Promise<ApiTransportResponse | undefined>, routeProbe?: ReactNode) {
  const kernel = createReadReceiptsKernel({ receipts: [{ kind: 'track', targetId: 'daily', readThroughMs: 0, manualUnread: true }] });
  const fixture = renderDailyFixture({ initial, routeProbe, prepareReport, receipts: kernel, reply: async request => {
    const extra = await reply?.(request); if (extra !== undefined) return extra;
    if (request.path === '/api/v1/tracks/daily') return { status: 200, statusText: 'OK', body: fixtureSnapshot(fixtureTrack('daily', { title: 'Staged Track' }), [], fixtureReport(SOURCE)) };
    if (request.path === '/api/v1/tracks/daily/report') return { status: 200, statusText: 'OK', body: { taskDiagnostics: [] } };
    if (request.path === '/api/tracks/daily/backlinks') return { status: 200, statusText: 'OK', body: { backlinks: [], truncated: false, skipped_sources: 0 } };
    return undefined;
  } });
  return { ...fixture, kernel };
}
const fixtures: ReturnType<typeof setup>[] = [];
function frames() {
  let sequence = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { pending.set(++sequence, callback); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { pending.delete(id); });
  return { async next() {
    const callbacks = [...pending.values()]; pending.clear();
    await act(async () => { for (const callback of callbacks) callback(0); await Promise.resolve(); });
  } };
}
afterEach(() => { cleanup(); for (const fixture of fixtures.splice(0)) fixture.client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.getElementById('root')?.remove(); });

it('prepares and commits a ready report without waiting for animation frames', async () => {
  frames();
  const parse = vi.spyOn(markdown, 'parse');
  const fixture = setup(); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  await waitFor(() => expect(fixture.client.isFetching()).toBe(0));
  expect(fixture.requests.some(request => request.path === '/api/v1/tracks/daily')).toBe(true);
  await screen.findByRole('heading', { name: 'Staged report' });
  expect(parse.mock.calls.filter(([source]) => source === SOURCE)).toHaveLength(1);
});

it('does not acknowledge a Track while its report is waiting for presentation', async () => {
  frames();
  const held = heldPreparation();
  const fixture = setup(held.execute); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  await waitFor(() => expect(fixture.client.isFetching()).toBe(0));
  const receipts = () => fixture.kernel.posts().filter(request => request.method === 'POST'
    && request.path === '/api/v1/read-receipts/track/daily/read');
  expect(receipts()).toHaveLength(0);
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  await held.release(0);
  await screen.findByRole('heading', { name: 'Staged report' });
  await waitFor(() => expect(receipts().length).toBeGreaterThan(0));
});

function heldPreparation() {
  const jobs: { report: TrackReport | null; signal: AbortSignal; resolve: (value: PreparedReport) => void }[] = [];
  const execute: ReportPreparationPort = (report, signal) => new Promise<PreparedReport>(resolve => { jobs.push({ report, signal, resolve }); });
  return { jobs, execute, async release(index: number) {
    await act(async () => { jobs[index].resolve(prepareReportDocument(jobs[index].report)); await Promise.resolve(); });
  } };
}

it('keeps Track actions usable while preparation is held and retries a local failure', async () => {
  const frame = frames();
  let attempts = 0;
  const held = heldPreparation();
  const execute: ReportPreparationPort = (report, signal) => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error('Preparation unavailable')) : held.execute(report, signal);
  };
  const fixture = setup(execute); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  expect(attempts).toBe(1);
  await frame.next(); await frame.next();
  await screen.findByText('The report could not be loaded.');
  expect(fixture.kernel.posts().filter(request => request.path.includes('/track/daily/'))).toHaveLength(0);
  screen.getByRole('button', { name: 'Retry' }).click();
  await waitFor(() => expect(held.jobs).toHaveLength(1));
  screen.getByRole('button', { name: 'Rename track' }).click();
  await screen.findByRole('textbox', { name: 'Track title' });
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  await held.release(0);
  await screen.findByRole('heading', { name: 'Staged report' });
});

it('rejects an abandoned preparation across Track A→B→A', async () => {
  const frame = frames(); const held = heldPreparation();
  const fixture = setup(held.execute); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(1));
  await act(async () => { await fixture.router.navigate({ to: '/track/project' }); });
  await screen.findAllByText('Project evidence');
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(2));
  expect(held.jobs[0].signal.aborted).toBe(true);
  await act(async () => { await fixture.router.navigate({ to: '/track/daily' }); });
  await screen.findByRole('button', { name: 'Rename track' });
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(3));
  await held.release(0); await held.release(1);
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  expect(fixture.kernel.posts().filter(request => request.path.includes('/track/daily/'))).toHaveLength(0);
  await held.release(2);
  await screen.findByRole('heading', { name: 'Staged report' });
});

it('retains the displayed report while a replacement prepares and does not acknowledge it early', async () => {
  const frame = frames(); const held = heldPreparation();
  const fixture = setup(held.execute); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(1));
  await held.release(0);
  await screen.findByRole('heading', { name: 'Staged report' });
  await waitFor(() => expect(fixture.client.isFetching()).toBe(0));
  await act(() => fixture.client.setQueryData<TrackAggregateSnapshotDto>(queryKeys.trackDetail('daily'), detail => detail === undefined ? detail : ({
    ...detail, track: { ...detail.track, updatedAtMs: 200 }, report: fixtureReport('# Replacement report\n\nNew evidence.', 2),
  })));
  await waitFor(() => expect(held.jobs).toHaveLength(2));
  expect(screen.getByRole('heading', { name: 'Staged report' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Replacement report' })).toBeNull();
  expect(fixture.kernel.posts().some(request => (request.body as { readThroughMs: number }).readThroughMs === 200)).toBe(false);
  await held.release(1);
  await screen.findByRole('heading', { name: 'Replacement report' });
  expect(screen.queryByRole('heading', { name: 'Staged report' })).toBeNull();
  await waitFor(() => expect(fixture.kernel.stored('track', 'daily')?.readThroughMs).toBe(0));
  const before = held.jobs.length;
  await act(() => fixture.client.setQueryData<TrackAggregateSnapshotDto>(queryKeys.trackDetail('daily'), detail => detail === undefined ? detail : ({ ...detail, track: { ...detail.track, updatedAtMs: 300 } })));
  await waitFor(() => expect(fixture.kernel.stored('track', 'daily')?.readThroughMs).toBe(0));
  expect(held.jobs).toHaveLength(before);
});

it('uses the same report presentation boundary for a historical daily report', async () => {
  const frame = frames(); const held = heldPreparation();
  const fixture = setup(held.execute, '/?day=2026-10-04'); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  expect(held.jobs).toHaveLength(1);
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(1));
  await held.release(0);
  await screen.findByRole('heading', { name: 'Staged report' });
});

it('starts detail immediately and keeps a neutral shell until the selected detail arrives', async () => {
  frames(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fixture = setup(prepareReportDocument, '/track/daily', async request => {
    if (request.path === '/api/v1/tracks/daily') await gate;
    return undefined;
  }); fixtures.push(fixture);
  try {
    await waitFor(() => expect(fixture.requests.some(request => request.path === '/api/v1/tracks/daily')).toBe(true));
    await screen.findByText('Loading track…');
    expect(screen.queryByRole('button', { name: 'Rename track' })).toBeNull();
    expect(document.querySelector('[data-nc-report]')).toBeNull();
    expect(fixture.kernel.posts()).toHaveLength(0);
    await act(async () => { release(); await Promise.resolve(); });
    await screen.findByRole('button', { name: 'Rename track' });
    await screen.findByRole('heading', { name: 'Staged report' });
  } finally { release(); }
});

it('completes a valid empty report through the same committed read boundary', async () => {
  frames();
  const fixture = setup(prepareReportDocument, '/track/daily', request => request.path === '/api/v1/tracks/daily'
    ? { status: 200, statusText: 'OK', body: fixtureSnapshot(fixtureTrack('daily'), [], fixtureReport()) }
    : undefined);
  fixtures.push(fixture);
  await screen.findByRole('heading', { name: 'This page becomes your living report' });
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  await waitFor(() => expect(fixture.kernel.stored('track', 'daily')?.manualUnread).toBe(false));
});

it('never uses prepared content as a fallback when the report region did not mount', async () => {
  const held = heldPreparation();
  const view = renderHook(document => useTrackReportPresentation('daily', document, held.execute), {
    initialProps: fixtureReport(SOURCE), wrapper: TrackViewProvider,
  });
  await held.release(0);
  expect(view.result.current.resource.status).toBe('ready');
  view.rerender(fixtureReport('# Replacement', 2));
  expect(view.result.current.visible).toBeNull();
});

it('commits a cache hit immediately and retains only that committed revision during refresh', async () => {
  const frame = frames(); const held = heldPreparation(); let delay = false;
  const execute: ReportPreparationPort = (report, signal) => delay ? held.execute(report, signal) : prepareReportDocument(report);
  const fixture = setup(execute); fixtures.push(fixture);
  await screen.findByRole('button', { name: 'Rename track' });
  await frame.next(); await frame.next();
  await screen.findByRole('heading', { name: 'Staged report' });
  await act(async () => { await fixture.router.navigate({ to: '/track/project' }); });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Rename track' }).textContent).toContain('Project evidence'));
  await frame.next(); await frame.next();
  await screen.findByRole('heading', { name: 'Project result' });
  await act(async () => { await fixture.router.navigate({ to: '/track/daily' }); });
  await screen.findAllByText('Staged Track');
  await waitFor(() => expect(fixture.client.isFetching()).toBe(0));
  expect(screen.getByRole('heading', { name: 'Staged report' })).toBeTruthy();
  delay = true;
  await act(() => fixture.client.setQueryData<TrackAggregateSnapshotDto>(queryKeys.trackDetail('daily'), detail => detail === undefined ? detail : ({
    ...detail, report: fixtureReport('# Current visit revision', 2),
  })));
  await screen.findByText('Updating report…');
  await frame.next(); await frame.next();
  await waitFor(() => expect(held.jobs).toHaveLength(1));
  const detail = fixture.client.getQueryData<TrackAggregateSnapshotDto>(queryKeys.trackDetail('daily'));
  expect(detail?.report.blocks[0].markdown).toBe('# Current visit revision');
  expect(held.jobs[0].report?.blocks?.[0]).toMatchObject({ payload: { markdown: '# Current visit revision' } });
  expect(screen.getByRole('heading', { name: 'Staged report' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Current visit revision' })).toBeNull();
  await held.release(0);
  await screen.findByRole('heading', { name: 'Current visit revision' });
});

it('keeps the report layout but waits for Flow before reading and restoring scroll', async () => {
  function SavedScroll() {
    const views = useTrackViews();
    useLayoutEffect(() => { views?.ensure('daily').scroll.set('page', { top: 240, left: 0 }); }, [views]);
    return null;
  }
  let release!: (response: ApiTransportResponse) => void;
  const views = new Promise<ApiTransportResponse>(resolve => { release = resolve; });
  const lead = fixtureSession('lead', 'daily', { isLead: true, title: 'Lead' });
  const fixture = setup(prepareReportDocument, '/track/daily', request => {
    if (request.path === '/api/v1/tracks/daily/views') return views;
    if (request.path === '/api/v1/tracks/daily') return { status: 200, statusText: 'OK',
      body: fixtureSnapshot(fixtureTrack('daily', { leadSessionId: lead.id,
        flowSpecJson: JSON.stringify({ rev: 1, nodes: [{ id: 'release' }] }) }), [lead], fixtureReport()) };
    return undefined;
  }, <SavedScroll />);
  fixtures.push(fixture);
  const region = await screen.findByRole('region', { name: 'Track report' });
  const page = document.querySelector<HTMLElement>('[data-nc-track-page]')!;
  expect(screen.queryByRole('region', { name: 'Lead' })).toBeNull();
  expect(fixture.kernel.posts()).toHaveLength(0);
  expect(region.getAttribute('aria-busy')).toBe('true');
  expect(page.scrollTop).toBe(0);

  release({ status: 200, statusText: 'OK', body: { flowRev: 1, flow: {
    rev: 1, nodes: [{ id: 'release', title: 'Plan the release', doKind: 'track', status: 'done' }], archived: [],
  } } });
  await screen.findByRole('heading', { name: 'Plan the release' });
  expect(region.getAttribute('aria-busy')).toBe('false');
  expect(page.scrollTop).toBe(240);
  await waitFor(() => expect(fixture.kernel.stored('track', 'daily')?.manualUnread).toBe(false));
});
