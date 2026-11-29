import '../../styles/entry.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render } from '@testing-library/react';
import { Profiler, StrictMode } from 'react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import type { ApiRequest, ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { trackDetail } from '../../../../core/events/query-keys.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import { CurrentUserScope } from '../auth/current-user.tsx';
import { ThemeProvider } from '../theme/public.tsx';
import { sessionPage } from './conversation-session-data.ts';
import { createAppRouter } from './public.tsx';
import { fixtureBootstrap, fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { createMemoryStorage } from './share-reuse-fixture.ts';
import { bootTestCardRuntime } from './test-card-runtime.ts';

afterEach(cleanup);

it.each(['report', 'workspace-pending'] as const)(
  'opens the appropriate Lead surface on the first Track commit without showing the context panel (%s)',
  async (mode) => {
  await page.viewport(1280, 800);
  const identity = { userId: 'new-track-open-planner', displayName: 'Owner', username: 'owner', expiresAtMs: 2000000000000, mode: 'owner', role: 'owner', sessionId: 'one' } as const;
  const area = { id: 'work', name: 'Work', color: '#5B8DEF', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 };
  const track = fixtureTrack('created', { areaId: area.id, title: 'Created track' });
  const planner = fixtureSession('planner', track.id, { title: 'Planner', isLead: true });
  let snapshot = mode === 'workspace-pending'
    ? { ...fixtureSnapshot(track, [planner]), workspacePreparation: 'pending' as const }
    : fixtureSnapshot(track, [planner], fixtureReport('# Initial report\n\nReady.'));
  const messages: ApiRequest[] = [];
  const ok = (body: unknown): Promise<ApiTransportResponse> => Promise.resolve({ status: 200, statusText: 'OK', body });
  const transport: ApiTransportPort = { send(request) {
    if (request.method === 'POST' && request.path === '/api/v1/tracks') {
      return Promise.resolve({ status: 201, statusText: 'Created', body: snapshot });
    }
    if (request.path.includes('/workspace-options')) return ok({ defaultId: 'direct', options: [{ id: 'direct', label: 'Direct folder', description: 'Use this folder' }] });
    if (request.path === '/api/v1/areas') return ok([area]);
    if (request.path.startsWith('/api/v1/bootstrap')) return ok(fixtureBootstrap(['codex']));
    if (request.path === '/api/v1/tracks/created') return ok(snapshot);
    if (request.path.includes('/sessions/planner/items?')) return ok(sessionPage(planner));
    if (request.method === 'POST' && request.path === '/api/v1/sessions/planner/messages') {
      messages.push(request);
      return Promise.resolve({ status: 202, statusText: 'Accepted', body: { sessionId: planner.id, messageId: 'initial-message', turnId: 'turn-initial', delivery: 'accepted', replay: false } });
    }
    return ok([]);
  } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const submittedStorage = createMemoryStorage();
  const router = createAppRouter({
    client, transport, prepareReport: prepareReportDocument, cards: bootTestCardRuntime(),
    unauthorized: createUnauthorizedChannel({ enqueue: (task) => task() }),
    submittedStorage: () => submittedStorage,
  });
  router.update({ history: createMemoryHistory({ initialEntries: ['/area/work/new'] }) });
  const commits: { lead: boolean; report: boolean; drawerOpen: boolean; panelVisible: boolean; greetingBeforeSend: boolean }[] = [];
  const panelVisibility: boolean[] = [];
  const recordPanel = () => {
    const panel = document.querySelector('[data-nc-track-page] [data-nc-panel]');
    if (panel === null) return;
    const panelVisible = panel.getClientRects().length > 0 && getComputedStyle(panel).visibility !== 'hidden';
    panelVisibility.push(panelVisible);
    // The embedded portal needs its host ref first. Count surface commits from
    // the first Lead, Report, or Drawer, rather than the empty host attachment.
    if (commits.length === 0 && document.querySelector('section[aria-label="Lead"], section[aria-label="Track report"], [data-nc-drawer-open]') === null) return;
    commits.push({
      lead: document.querySelector('section[aria-label="Lead"]') !== null,
      report: document.querySelector('section[aria-label="Track report"]') !== null,
      drawerOpen: document.querySelector('[data-nc-drawer-open]') !== null,
      panelVisible,
      greetingBeforeSend: messages.length === 0 && document.querySelector('section[aria-label="Lead"] h1') !== null,
    });
  };
  const observer = new MutationObserver(recordPanel);
  const onCommit = () => {
    // React can make several commits before the observer's microtask runs.
    if (observer.takeRecords().length > 0) recordPanel();
  };
  render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ThemeProvider storage={createMemoryStorage()}>
          <Profiler id="new-track" onRender={onCommit}>
            <CurrentUserScope value={identity}><RouterProvider router={router} /></CurrentUserScope>
          </Profiler>
        </ThemeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );

  const message = 'Start the track';
  await page.getByLabelText('What this track should do').fill(message);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-nc-drawer-open'] });
  try {
    await page.getByRole('button', { name: 'Create track' }).click();
    if (mode === 'report') {
      const drawer = page.getByRole('complementary', { name: 'Planner' });
      await expect.element(drawer.getByRole('combobox', { name: 'Message' })).toHaveFocus();
      expect(commits[0]).toMatchObject({ lead: false, report: true, drawerOpen: true, panelVisible: false });
      await expect.poll(() => messages.map(({ body }) => body)).toEqual([expect.objectContaining({ content: message })]);
    } else {
      const lead = page.getByRole('region', { name: 'Lead', exact: true });
      await expect.element(lead).toBeVisible();
      await expect.element(lead.getByText('Preparing the workspace.')).toBeVisible();
      expect(commits[0]).toEqual({ lead: true, report: false, drawerOpen: false, panelVisible: false, greetingBeforeSend: false });
      expect(document.querySelector('section[aria-label="Track report"]')).toBeNull();
      expect(document.querySelector('[data-nc-drawer-open]')).toBeNull();
      snapshot = { ...snapshot, workspacePreparation: null };
      await act(async () => { await client.invalidateQueries({ queryKey: trackDetail(track.id) }); });
      await expect.poll(() => messages.map(({ body }) => body)).toEqual([expect.objectContaining({ content: message })]);
      await expect.element(lead.getByRole('combobox', { name: 'Message' })).toHaveFocus();
      await expect.element(lead).toBeVisible();
      await expect.element(page.getByText('Preparing the workspace.')).not.toBeInTheDocument();
      expect(commits.filter(commit => !commit.lead || commit.report || commit.drawerOpen || commit.greetingBeforeSend)).toEqual([]);
    }
    expect(router.state.location.pathname).toBe('/track/created');
    expect(panelVisibility).not.toContain(true);
  } finally {
    observer.disconnect();
  }
});
