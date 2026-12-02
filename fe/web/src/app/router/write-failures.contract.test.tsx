import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import { fixtureSnapshot,fixtureTrack } from './session-contract-fixture.ts';
// @vitest-environment jsdom
// #2131 S1: every non-chat write on these surfaces settles through one runner and reads its failure through the write's
// table. A lost answer shows the write's fixed state, never transport text or a connection sentence, and a DELETE retried
// after one and answered 404 is done.
import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider,createMemoryHistory } from '@tanstack/react-router';
import { cleanup,render,screen,waitFor,within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach,describe,expect,it } from 'vitest';

import type { ApiRequest,ApiTransportPort,ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { withReadReceipts } from '../providers/read-receipts-fixture.tsx';
import { ThemeProvider } from '../theme/public.tsx';
import { createAppRouter } from './public.tsx';

const unauthorized = createUnauthorizedChannel({ enqueue: (task) => task() });
const area = { id: 'c1', name: 'One', color: '#123456', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 };
const openTrack = fixtureTrack('w1', { areaId: 'c1', title: 'Reliable', cwd: '/tmp', sortOrder: 1, closedAtMs: null, createdAtMs: 1, updatedAtMs: 1 });
const card = { id: 'k1', trackId: 'w1', title: 'Build log', cwd: '/tmp', status: 'running', createdAtMs: 1 };
const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
const notFound: ApiTransportResponse = { status: 404, statusText: 'Not Found', body: { error: 'track not found', code: 'not_found' } };
/** What a lost answer, a timeout or an unreadable answer would put on screen if the raw failure were shown. */
const RAW_OR_CONNECTIVITY = /Transport request failed|timed out|schema|offline|reconnect|connection/i;

/** `stale`: track reads stop answering, so only a write's own cache update can change the page. */
type World = { closed: boolean; gone: boolean; stale: boolean };

/** The real app over a fake server: reads answer from `world`, and every write goes to `write`. */
function renderApp(path: string, write: (request: ApiRequest, world: World) => Promise<ApiTransportResponse>, closed = false) {
  const world: World = { closed, gone: false, stale: false };
  const writes: ApiRequest[] = [];
  const reads: string[] = [];
  const transport: ApiTransportPort = { send(request) {
      if (request.path.includes('/workspace-options')) return Promise.resolve({ status: 200, statusText: 'OK', body: { defaultId: 'direct', options: [{ id: 'direct', label: 'Direct folder', description: 'Use this folder' }] } });
    if (request.method !== 'GET') { writes.push(request); return write(request, world); }
    reads.push(request.path);
    const track = { ...openTrack, closedAtMs: world.closed ? 2 : null };
    if (request.path.startsWith('/api/v1/today/daily')) return Promise.resolve(ok(null));
    if (request.path === '/api/v1/areas') return Promise.resolve(ok([area]));
    if (request.path === '/api/v1/areas/c1/tracks?includeClosed=true') return Promise.resolve(ok(world.gone ? [] : [track]));
    if (request.path === '/api/v1/tracks/w1' && world.stale) return new Promise<ApiTransportResponse>(() => undefined);
    if (request.path === '/api/v1/tracks/w1') return Promise.resolve(world.gone ? notFound : ok(fixtureSnapshot(track, [])));
    if (request.path === '/api/v1/tracks/w1/terminals') return world.stale ? new Promise<ApiTransportResponse>(() => undefined) : Promise.resolve(ok([card]));
    if (request.path === '/api/settings') return Promise.resolve(ok({}));
    if (request.path === '/api/v1/bootstrap') return Promise.resolve(ok({ areaCreateIdempotency: true }));
    return Promise.resolve(ok([]));
  } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ prepareReport: prepareReportDocument, transport: withReadReceipts(transport), unauthorized, client });
  router.update({ history: createMemoryHistory({ initialEntries: [path] }) });
  render(<QueryClientProvider client={client}><ThemeProvider storage={{ getItem: () => null, setItem: () => undefined }}>
    <RouterProvider router={router} />
  </ThemeProvider></QueryClientProvider>);
  return { world, writes, reads, router };
}

const lost = (): Promise<ApiTransportResponse> => Promise.reject(new Error('socket hang up'));

async function rail() { return screen.findByRole('navigation', { name: 'Workspace' }); }
async function trackMenu(item: string) {
  await userEvent.click(await screen.findByRole('button', { name: 'Track actions for Reliable' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}
async function areaMenu(item: string) {
  await userEvent.click(await screen.findByRole('button', { name: 'Area actions for One' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
}
async function deleteFromRail() {
  await userEvent.click(await within(await rail()).findByRole('button', { name: 'Delete Reliable' }));
  await userEvent.click(screen.getByRole('button', { name: 'Delete track' }));
}

afterEach(cleanup);

describe('a lost answer shows the write’s fixed state, never transport text', () => {
  /* Name, route, press, the fixed state shown; the track starts closed only where the press is Reopen. */
  const surfaces: ReadonlyArray<readonly [string, string, () => Promise<void>, string]> = [
    ['sidebar pin', '/', async () => {
      await userEvent.click(await within(await rail()).findByRole('button', { name: 'Actions for track Reliable' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Pin globally' }));
    }, 'The pin change is unconfirmed.'],
    ['rename', '/track/w1', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Rename track' }));
      await userEvent.clear(screen.getByRole('textbox', { name: 'Track title' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Track title' }), 'Renamed{Enter}');
    }, 'The rename is unconfirmed.'],
    ['close', '/track/w1', () => trackMenu('Close'), 'Closing the track is unconfirmed.'],
    ['reopen', '/track/w1', () => trackMenu('Reopen'), 'Reopening the track is unconfirmed.'],
    ['track delete', '/', deleteFromRail, 'The delete is unconfirmed.'],
    ['area delete', '/', async () => {
      await areaMenu('Delete area');
      await userEvent.type(screen.getByRole('textbox', { name: 'Type One to confirm.' }), 'One');
      await userEvent.click(screen.getByRole('button', { name: 'Delete area' }));
    }, 'The delete is unconfirmed.'],
    ['terminal delete', '/track/w1', async () => {
      await screen.findByRole('region', { name: 'Terminals' });
      await userEvent.click(await screen.findByRole('button', { name: /^Build log/ }));
      await userEvent.click(await screen.findByRole('button', { name: 'Terminal actions for Build log' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete terminal Build log' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete terminal' }));
    }, 'The delete is unconfirmed.'],
    ['area edit', '/', async () => {
      await areaMenu('Edit area');
      await userEvent.clear(screen.getByRole('textbox', { name: /^Name/ }));
      await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Renamed');
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    }, 'The area update is unconfirmed.'],
    /* The creates keep S0's key handling; a lost answer is their fixed unconfirmed state. */
    ['track create', '/', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'New track in One' }));
      await userEvent.type(await screen.findByLabelText('What this track should do'), 'Ship it');
      await userEvent.click(screen.getByRole('button', { name: 'Create track' }));
    }, 'The track creation is unconfirmed. Try again to check the same track.'],
    ['area create', '/', async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'New area' }));
      await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Two');
      await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    }, 'Creation could not be confirmed. Try again to safely check the same area.'],
  ];

  it.each(surfaces)('%s', async (name, path, press, fixed) => {
    const { writes } = renderApp(path, lost, name === 'reopen');
    await press();
    await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toContainEqual(expect.stringContaining(fixed)));
    expect(writes.length).toBeGreaterThan(0);
    for (const alert of screen.getAllByRole('alert')) expect(alert.textContent).not.toMatch(RAW_OR_CONNECTIVITY);
  });
});

it('reads the track again after a patch whose answer was lost: it may have been stored', async () => {
  const { reads } = renderApp('/track/w1', lost);
  await screen.findByRole('button', { name: 'Track actions for Reliable' });
  await waitFor(() => expect(reads).toContain('/api/v1/tracks/w1'));
  const before = reads.filter((path) => path === '/api/v1/tracks/w1').length;
  await trackMenu('Close');
  await screen.findByText('Closing the track is unconfirmed.');
  await waitFor(() => expect(reads.filter((path) => path === '/api/v1/tracks/w1').length).toBeGreaterThan(before));
});

describe('a DELETE retried after a lost answer and answered 404 is done', () => {
  it('drops the track from the rail with no error', async () => {
    let attempt = 0;
    const { writes } = renderApp('/', (_request, world) => {
      /* The first delete landed but its answer was lost, and reads have not caught up yet; the retry meets the 404. */
      attempt += 1;
      if (attempt === 1) return lost();
      world.gone = true;
      return Promise.resolve(notFound);
    });
    await deleteFromRail();
    const dialog = screen.getByRole('dialog', { name: 'Delete this track?' });
    expect((await within(dialog).findByRole('alert')).textContent).toContain('The delete is unconfirmed.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete track' }));
    await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Workspace' })).queryByText('Reliable')).toBeNull());
    expect(screen.queryAllByRole('alert').map((alert) => alert.textContent)).toEqual([]);
    expect(writes.map((request) => `${request.method} ${request.path}`)).toEqual(['DELETE /api/v1/tracks/w1', 'DELETE /api/v1/tracks/w1']);
  });

  /* #2131 S2: the inventory draws the cached data, so a done delete drops the terminal there rather than waiting for a read. */
  it('drops the terminal from the inventory before any read answers', async () => {
    let attempt = 0;
    const { writes } = renderApp('/track/w1', (_request, world) => {
      attempt += 1;
      if (attempt === 1) return lost();
      world.stale = true;
      return Promise.resolve({ status: 404, statusText: 'Not Found', body: { error: 'terminal not found', code: 'not_found' } });
    });
    const deleteCard = async () => {
      await screen.findByRole('region', { name: 'Terminals' });
      await userEvent.click(await screen.findByRole('button', { name: /^Build log/ }));
      await userEvent.click(await screen.findByRole('button', { name: 'Terminal actions for Build log' }));
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete terminal Build log' }));
      await userEvent.click(screen.getByRole('button', { name: 'Delete terminal' }));
    };
    await deleteCard();
    const dialog = screen.getByRole('dialog', { name: 'Delete this terminal?' });
    expect((await within(dialog).findByRole('alert')).textContent).toContain('The delete is unconfirmed.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete terminal' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Build log/ })).toBeNull());
    expect(screen.queryAllByRole('alert').map((alert) => alert.textContent)).toEqual([]);
    expect(writes.map((request) => `${request.method} ${request.path}`)).toEqual(['DELETE /api/v1/tracks/w1/terminals/k1', 'DELETE /api/v1/tracks/w1/terminals/k1']);
  });

  it('leaves the deleted track’s own page as a delete that held', async () => {
    let attempt = 0;
    const { router } = renderApp('/track/w1', (_request, world) => {
      /* The first delete landed but its answer was lost, and reads have not caught up yet; the retry meets the 404. */
      attempt += 1;
      if (attempt === 1) return lost();
      world.gone = true;
      return Promise.resolve(notFound);
    });
    await trackMenu('Delete track');
    await userEvent.click(screen.getByRole('button', { name: 'Delete track' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this track?' });
    expect((await within(dialog).findByRole('alert')).textContent).toContain('The delete is unconfirmed.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete track' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(screen.queryByText('The delete is unconfirmed.')).toBeNull();
  });
});
