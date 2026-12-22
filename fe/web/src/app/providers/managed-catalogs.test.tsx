import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it } from 'vitest';
import type { ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { useManagedProviderCatalogs, useManagedProviders } from './managed-providers.ts';

afterEach(cleanup);
const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
const provider = (name: string, model: string) => ({ provider: name, supportsFork: false, available: true, models: [model], modelCatalog: [], permissionModes: [] });
const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });

it('keeps a late catalog from a previous execution target out of the current provider list', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const requests: string[] = [];
  let release!: (response: ApiTransportResponse) => void;
  const held = new Promise<ApiTransportResponse>(resolve => { release = resolve; });
  const transport: ApiTransportPort = { send(request) {
    requests.push(request.path);
    if (request.path === '/api/v1/targets/old/providers') return held;
    if (request.path === '/api/v1/targets/new/providers') return Promise.resolve(ok([provider('grok', 'new-model')]));
    throw new Error(`Unexpected request: ${request.path}`);
  } };
  const { result, rerender } = renderHook(({ targetId }) => useManagedProviderCatalogs(transport, unauthorized, targetId), {
    initialProps: { targetId: 'old' },
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(requests).toEqual(['/api/v1/targets/old/providers']));
  rerender({ targetId: 'new' });
  await waitFor(() => expect(result.current.catalogs[0]?.models[0]?.id).toBe('new-model'));
  expect(result.current.providers.data?.map(entry => entry.availability.provider)).toEqual(['grok']);
  await act(async () => { release(ok([provider('codex', 'late-old-model')])); await held; });
  expect(result.current.catalogs.map(catalog => catalog?.models[0]?.id)).toEqual(['new-model']);
  expect(requests).toEqual(['/api/v1/targets/old/providers', '/api/v1/targets/new/providers']);
  client.clear();
});

it.each([
  { targetId: 'local', path: '/api/v1/bootstrap?scope=managed', refreshPath: '/api/v1/bootstrap?scope=managed&refresh=true' },
  { targetId: 'ssh/remote', path: '/api/v1/targets/ssh%2Fremote/providers', refreshPath: '/api/v1/targets/ssh%2Fremote/providers?refresh=true' },
])('shares one catalog and availability request and refreshes both for $targetId', async ({ targetId, path, refreshPath }) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  const requests: string[] = [];
  const transport: ApiTransportPort = { send(request) {
    requests.push(request.path);
    const refreshing = request.path === refreshPath;
    const providers = [
      { ...provider('codex', refreshing ? 'new-codex-model' : 'codex-model'), available: !refreshing },
      provider('claude', 'claude-model'),
    ];
    return Promise.resolve(ok(targetId === 'local' ? { version: 'test', areas: [], templates: [], providers } : providers));
  } };
  const { result, unmount } = renderHook(() => ({
    managed: useManagedProviders(transport, unauthorized, true, targetId),
    menu: useManagedProviderCatalogs(transport, unauthorized, targetId),
  }), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  await waitFor(() => expect(result.current.menu.providers.data).toHaveLength(2));
  expect(requests).toEqual([path]);
  expect(result.current.managed.groups.map(group => [group.availability.status, group.catalog?.models[0]?.id]))
    .toEqual([['ready', 'codex-model'], ['ready', 'claude-model']]);
  expect(result.current.menu.catalogs.map(catalog => catalog?.models[0]?.id)).toEqual(['codex-model', 'claude-model']);

  await act(async () => { await result.current.managed.recheck(); });
  await waitFor(() => expect(result.current.managed.groups.map(group => [group.availability.status, group.catalog?.models[0]?.id]))
    .toEqual([['unavailable', 'new-codex-model'], ['ready', 'claude-model']]));
  expect(result.current.menu.catalogs.map(catalog => catalog?.models[0]?.id)).toEqual(['new-codex-model', 'claude-model']);
  expect(requests).toEqual([path, refreshPath]);
  unmount();
  client.clear();
});
