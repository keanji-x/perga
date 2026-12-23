import '../../styles/entry.css';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import type { ApiRequest, ApiTransportPort } from '../../../../core/api/types.ts';
import type { SystemInfoDto, SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import { EventStream, type EventStreamSink } from '../../systems/events/event-stream.ts';
import { createFakeSocketFactory } from '../../systems/events/fake-socket.ts';
import { WebSocketDriver } from '../../systems/events/websocket-driver.ts';
import { EventBridge } from '../events/event-bridge.tsx';
import { LiveConnectionProvider, SystemUpgradeProvider } from '../providers/connection-status.tsx';
import { SystemUpgradeMonitor, useSystemUpgrade } from '../providers/system-upgrade.tsx';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { SystemUpgradeBannerHost } from './system-upgrade-banner.tsx';
import { AboutPane } from '../../features/settings/public.tsx';
import { createAppRouter } from '../router/public.tsx';
import { fixtureBootstrap } from '../router/session-contract-fixture.ts';
import { ThemeProvider } from '../theme/public.tsx';

afterEach(cleanup);
function VersionCard() { return <AboutPane system={useSystemUpgrade()} />; }
it('keeps draft text through draining, restart, and build changes and displays the version card', async () => {
  await page.viewport(1100, 800);
  let info: SystemInfoDto = { releaseId: 'r1', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1', schemaVersion: 11, draining: false, activeDispatches: 0 };
  const send = vi.fn(() => Promise.resolve({ status: 200, statusText: 'OK', body: info }));
  const transport = { send };
  const unauthorized = createUnauthorizedChannel({ enqueue: callback => callback() }, { report: vi.fn() });
  let sink!: EventStreamSink;
  const stream = EventStream.create('ws://test.invalid', { start: (_configuration, _url, next) => { sink = next; next.connectionState('connected'); }, stop: vi.fn() });
  const client = new QueryClient();
  const cursor = { read: () => null, write: vi.fn(), adopt: vi.fn(), clear: vi.fn() };
  render(<QueryClientProvider client={client}><SystemUpgradeProvider><LiveConnectionProvider>
    <EventBridge client={client} stream={stream} cursor={cursor} syncEventVersion={1} dbInstanceId="test" />
    <SystemUpgradeMonitor transport={transport} unauthorized={unauthorized} />
    <SystemUpgradeBannerHost /><textarea aria-label="Unsent message" /><VersionCard />
  </LiveConnectionProvider></SystemUpgradeProvider></QueryClientProvider>);
  await waitFor(() => expect(screen.getByText('w1')).toBeTruthy());
  expect(screen.getByText('w1').getBoundingClientRect().height).toBeGreaterThan(0);
  await userEvent.fill(screen.getByRole('textbox'), 'Keep my unsent draft');
  act(() => sink.frame({ type: 'event', meta: { id: 0, eventVersion: 1 }, event: { ev: 'system.upgrade_status', data: { draining: true, activeDispatches: 2 } } }));
  const upgradeBanner = screen.getByRole('complementary', { name: 'System upgrade' });
  const upgradeStatus = within(upgradeBanner).getByRole('status');
  expect(upgradeStatus.textContent).toContain('2 active dispatches');
  expect(upgradeBanner.getBoundingClientRect().top).toBeLessThan(screen.getByRole('textbox').getBoundingClientRect().top);
  info = { ...info, releaseId: 'r2', draining: true, activeDispatches: 2 };
  act(() => sink.connectionState('disconnected'));
  expect(upgradeStatus.textContent).toContain('Reconnecting during upgrade');
  act(() => sink.connectionState('connected'));
  await waitFor(() => expect(screen.getAllByText('r2').length).toBeGreaterThanOrEqual(1));
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  info = { ...info, webBuildId: 'w2', draining: false, activeDispatches: 0 };
  const reads = send.mock.calls.length;
  act(() => sink.connectionState('disconnected'));
  act(() => sink.connectionState('connected'));
  // Separate transitions can coalesce, so the periodic read is also exercised.
  await waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(reads), { timeout: 7000 });
  await waitFor(() => expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Keep my unsent draft');
  expect(screen.getByText('w2')).toBeTruthy();
  act(() => sink.frame({ type: 'event', meta: { id: 0, eventVersion: 1 }, event: { ev: 'system.upgrade_status', data: { draining: false, activeDispatches: 0, receipt: { jobId: 'j1', oldReleaseId: 'r1', newReleaseId: 'r2', status: 'succeeded', error: null, rollbackError: null, notifyTrackId: null, finishedAt: 100, changed: ['web'] } } } }));
  expect(screen.getByText('Latest upgrade receipt')).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Dismiss upgrade receipt' }));
  expect(screen.getAllByText(/Upgrade succeeded/)).toHaveLength(1); // Settings retains the receipt.
  expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
});

it.each([[1100, 'failed'], [320, 'succeeded'], [320, 'refused']])('checks on request and reconciles the result at %ipx (%s)', async (width, status) => {
  await page.viewport(width, 800);
  const notes = `## Install\n\nRelease notes with a long reference: ${'a'.repeat(250)}\n\n\`\`\`sh\nperga upgrade v1.1.0\n\`\`\``;
  const release: SystemReleaseCheckResponse = {
    currentReleaseId: 'v1.0.0', currentVersion: '1.0.0', repository: 'keanji-x/perga', latestTag: 'v1.1.0',
    releaseName: null, htmlUrl: 'https://github.com/keanji-x/perga/releases/tag/v1.1.0', publishedAt: null, body: notes,
    updateAvailable: true, canApply: true, cannotApplyReason: null, changedComponents: ['termBridge'],
    restartHost: true, restartTermBridge: true, checkedAtMs: 123,
  };
  const requests: ApiRequest[] = [];
  let resolveCheck: (() => void) | null = null;
  const transport: ApiTransportPort = { send(request) {
    if (request.path.startsWith('/api/v1/system/updates/')) requests.push(request);
    if (request.path === '/api/v1/system/updates/check') {
      return new Promise((resolve) => {
        resolveCheck = () => resolve({ status: 200, statusText: 'OK', body: release });
      });
    }
    if (request.path === '/api/v1/system/updates/apply') {
      if (status === 'refused') return Promise.resolve({ status: 409, statusText: 'Conflict', body: {
        code: 'conflict', error: 'The update service could not start. Your current version is still running.', nextStep: null,
      } });
      return Promise.resolve({ status: 202, statusText: 'Accepted', body: { jobId: 'job-1', status: 'queued' } });
    }
    return Promise.resolve({ status: 200, statusText: 'OK', body: request.path.startsWith('/api/v1/bootstrap') ? fixtureBootstrap() : [] });
  } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unauthorized = createUnauthorizedChannel({ enqueue: callback => callback() });
  const { factory, sockets } = createFakeSocketFactory();
  const cursor = { read: () => null, write: vi.fn(), adopt: vi.fn(), clear: vi.fn() };
  const stream = EventStream.create('ws://test.invalid/api/v1/events', new WebSocketDriver({
    cursor, socketFactory: factory, probeUnauthorized: () => Promise.resolve(), onUnauthorized: vi.fn(),
  }));
  const router = createAppRouter({ prepareReport: prepareReportDocument, transport, unauthorized, client });
  router.update({ history: createMemoryHistory({ initialEntries: ['/settings/about'] }) });
  render(<QueryClientProvider client={client}>
    <SystemUpgradeProvider><LiveConnectionProvider>
      <EventBridge client={client} stream={stream} cursor={cursor} syncEventVersion={1} dbInstanceId="test" />
      <ThemeProvider storage={{ getItem: () => null, setItem: () => undefined }}>
        <RouterProvider router={router} />
      </ThemeProvider>
    </LiveConnectionProvider></SystemUpgradeProvider>
  </QueryClientProvider>);

  act(() => {
    sockets[0].open();
    sockets[0].message(JSON.stringify({ kind: '_replay_complete', tipId: 0 }));
  });
  const check = await screen.findByRole('button', { name: 'Check for updates' });
  expect(requests).toEqual([]);
  await userEvent.click(check);
  const checkingStatus = await screen.findByText('Checking for updates…');
  const spinner = checkingStatus.closest('[role="status"]')?.querySelector('[data-nc-activity="working"]');
  expect(spinner).toBeTruthy();
  expect(spinner!.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(spinner!.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(check.getAttribute('aria-busy')).toBe('true');
  act(() => resolveCheck?.());
  const summary = await screen.findByText('Release notes', { selector: 'summary' });
  const details = summary.closest('details')!;
  await userEvent.click(summary);
  expect(details.open).toBe(true);
  expect(within(details).getByRole('heading', { name: 'Install' })).toBeTruthy();
  expect(screen.getByText(`Release notes with a long reference: ${'a'.repeat(250)}`)).toBeTruthy();
  expect(details.querySelector('pre code')?.textContent).toBe('perga upgrade v1.1.0');
  expect(within(details).getByRole('button', { name: 'Copy code' })).toBeTruthy();
  expect(details.getBoundingClientRect().width).toBeCloseTo(screen.getByRole('region', { name: 'Updates' }).getBoundingClientRect().width, 0);
  expect(details.scrollWidth).toBe(details.clientWidth);
  await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
  expect(requests).toEqual([{ method: 'POST', path: '/api/v1/system/updates/check', credentials: 'include' }]);
  expect(screen.getAllByRole('status').some(status => status.textContent?.includes('Open terminal sessions will disconnect.'))).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Confirm update' }));
  if (status === 'refused') {
    expect((await screen.findByRole('alert')).textContent).toContain('Your current version is still running.');
    expect(details.open).toBe(true);
    const retry = screen.getByRole('button', { name: 'Try again' });
    expect(retry.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    retry.focus();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Confirm update' })).toBeTruthy();
    expect(requests.filter(request => request.path.endsWith('/apply'))).toHaveLength(1);
    return;
  }
  await waitFor(() => expect(screen.getAllByRole('status').some(status => status.textContent?.includes('Update to v1.1.0 queued.'))).toBe(true));
  expect(requests).toEqual([
    { method: 'POST', path: '/api/v1/system/updates/check', credentials: 'include' },
    { method: 'POST', path: '/api/v1/system/updates/apply', credentials: 'include',
      headers: { 'content-type': 'application/json' }, body: { tag: 'v1.1.0', restartTermBridge: true } },
  ]);
  expect(screen.queryByRole('button', { name: /^Check/ })).toBeNull();

  sockets[0].close();
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => {
    sockets[1].open();
    sockets[1].message(JSON.stringify({
      kind: 'system.upgrade_result', eventId: 1, eventVersion: 1,
      payload: { jobId: 'job-1', oldReleaseId: 'v1.0.0', newReleaseId: 'v1.1.0', status,
        error: status === 'failed' ? 'Update failed' : null, rollbackError: null, notifyTrackId: null,
        finishedAt: 100, changed: ['termBridge'] },
    }));
    sockets[1].message(JSON.stringify({ kind: '_replay_complete', tipId: 1 }));
  });
  expect(cursor.write).toHaveBeenCalledWith(1);
  expect(screen.queryByText(/Update to v1\.1\.0 queued\./)).toBeNull();
  expect(screen.getByText('Latest upgrade receipt')).toBeTruthy();
  if (status === 'failed') {
    const recheck = screen.getByRole('button', { name: 'Check again' });
    expect(recheck.getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByRole('button', { name: 'Pull & update' })).toBeTruthy();
  } else {
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeTruthy();
    expect(screen.queryByText(/v1\.1\.0 is available/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
  }
});
