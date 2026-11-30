import { fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';

import type { ApiRequest, ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import type { TrackDto } from '../../../../core/api/perga-v1.ts';
import { ThemeProvider } from '../theme/public.tsx';
import { createAppRouter } from './public.tsx';
import { bootTestCardRuntime } from './test-card-runtime.ts';

afterEach(cleanup);

const unauthorized = createUnauthorizedChannel({ enqueue: (task) => task() });
const area = {
  id: 'c1', name: 'Work', color: '#123456', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1,
};

type Harness = Readonly<{ requests: ApiRequest[]; client: QueryClient; healRefetch: () => void }>;

/** The whole router over a fake kernel whose PATCH flips `closedAtMs`; with `failRefetch` the detail reads after it fail until healed. */
function renderTrack(closedAt: number | null, { failRefetch = false } = {}): Harness {
  const requests: ApiRequest[] = [];
  let track: TrackDto = fixtureTrack('w1', { areaId: 'c1', title: 'Recover me', cwd: '/tmp', sortOrder: 1, closedAtMs: closedAt, createdAtMs: 1, updatedAtMs: 2 });
  let refetchFails = false;
  const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  const transport: ApiTransportPort = {
    send(request) {
      requests.push(request);
      if (request.path === '/api/v1/areas') return Promise.resolve(ok([area]));
      if (request.path === '/api/v1/areas/c1/tracks?includeClosed=true') return Promise.resolve(ok([track]));
      if (request.path === '/api/overlays?entity_kind=track') return Promise.resolve(ok([]));
      if (request.method === 'PATCH' && request.path === '/api/v1/tracks/w1') {
        const { closed } = request.body as { closed: boolean };
        track = { ...track, closedAtMs: closed ? 42 : null, updatedAtMs: track.updatedAtMs + 1 };
        refetchFails = failRefetch;
        return Promise.resolve(ok(track));
      }
      if (request.path === '/api/v1/tracks/w1') {
        if (refetchFails) {
          return Promise.resolve({ status: 500, statusText: 'Refresh failed', body: {} });
        }
        return Promise.resolve(ok(fixtureSnapshot(track, [])));
      }
      if (request.path.endsWith('/sessions')) return Promise.resolve(ok([]));
      if (request.path === '/api/settings') return Promise.resolve(ok({}));
      return Promise.resolve(ok([]));
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ prepareReport: prepareReportDocument,
    transport, unauthorized, client, cards: bootTestCardRuntime(),
  });
  router.update({ history: createMemoryHistory({ initialEntries: ['/track/w1'] }) });

  render(
    <QueryClientProvider client={client}>
      <ThemeProvider storage={{ getItem: () => null, setItem: () => undefined }}>
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { requests, client, healRefetch: () => { refetchFails = false; } };
}

function patches(requests: readonly ApiRequest[]): ApiRequest[] {
  return requests.filter((request) => request.method === 'PATCH' && request.path === '/api/v1/tracks/w1');
}

it('PATCHes closed: false and drops the Closed badge after Reopen', async () => {
  const { requests } = renderTrack(42);

  expect(await screen.findAllByRole('status', { name: 'Track closed' })).toHaveLength(2);
  await userEvent.click(await screen.findByRole('button', { name: 'Track actions for Recover me' }));
  expect(screen.queryByRole('menuitem', { name: 'Close' })).toBeNull();
  await userEvent.click(await screen.findByRole('menuitem', { name: /Reopen/ }));

  await waitFor(() => {
    expect(patches(requests)).toEqual([expect.objectContaining({ body: { closed: false } })]);
  });
  await waitFor(() => expect(screen.queryAllByRole('status', { name: 'Track closed' })).toHaveLength(0));
  await userEvent.click(screen.getByRole('button', { name: 'Track actions for Recover me' }));
  expect(screen.queryByRole('menuitem', { name: 'Reopen' })).toBeNull();
  expect(await screen.findByRole('menuitem', { name: 'Delete track' })).toBeTruthy();
});

it('PATCHes closed: true and shows the Closed badge after Close', async () => {
  const { requests } = renderTrack(null);

  await userEvent.click(await screen.findByRole('button', { name: 'Track actions for Recover me' }));
  expect(screen.queryAllByRole('status', { name: 'Track closed' })).toHaveLength(0);
  expect(screen.queryByRole('menuitem', { name: /Reopen/ })).toBeNull();
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Close' }));

  await waitFor(() => {
    expect(patches(requests)).toEqual([expect.objectContaining({ body: { closed: true } })]);
  });
  expect(await screen.findAllByRole('status', { name: 'Track closed' })).toHaveLength(2);
  await userEvent.click(screen.getByRole('button', { name: 'Track actions for Recover me' }));
  expect(screen.queryByRole('menuitem', { name: 'Close' })).toBeNull();
  expect(await screen.findByRole('menuitem', { name: 'Delete track' })).toBeTruthy();
});

it('after Close, a failed detail refetch leaves the last detail and its action, and the next read shows Reopen', async () => {
  const { requests, client, healRefetch } = renderTrack(null, { failRefetch: true });

  await userEvent.click(await screen.findByRole('button', { name: 'Track actions for Recover me' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Close' }));
  await waitFor(() => {
    expect(patches(requests)).toEqual([expect.objectContaining({ body: { closed: true } })]);
  });
  await waitFor(() => {
    expect(requests.filter((request) => request.method === 'GET' && request.path === '/api/v1/tracks/w1').length)
      .toBeGreaterThan(1);
  });
  /* No half-written detail: the page keeps the server's last one, where Close waits for the answer. */
  await userEvent.click(screen.getByRole('button', { name: 'Track actions for Recover me' }));
  expect((await screen.findByRole('menuitem', { name: 'Close' })).getAttribute('aria-disabled')).toBe('true');
  await userEvent.keyboard('{Escape}');

  /* The next read of the detail, as the `track.updated` event triggers it, brings the closed state. */
  healRefetch();
  await act(() => client.invalidateQueries({ queryKey: ['track', 'w1'] }));
  expect(await screen.findAllByRole('status', { name: 'Track closed' })).toHaveLength(2);
  await userEvent.click(screen.getByRole('button', { name: 'Track actions for Recover me' }));
  expect(await screen.findByRole('menuitem', { name: /Reopen/ })).toBeTruthy();
});
