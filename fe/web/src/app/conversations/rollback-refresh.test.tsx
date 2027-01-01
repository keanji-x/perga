import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { invalidationPlanFor } from '../../../../core/events/invalidation-plan.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { ConnectionStatusScope } from '../providers/connection-status.tsx';
import { SessionReferencePreview } from '../router/session-reference.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionItem, sessionPage, sessionReply, sessionTurn } from '../router/conversation-session-data.ts';
import { fixtureSession } from '../router/session-contract-fixture.ts';
import { ConversationProvider, useConversationCommands } from './public.tsx';
import { useConversationStore } from './store.ts';

afterEach(cleanup);

function deferredResponse() {
  let resolve!: (value: ApiTransportResponse) => void;
  const promise = new Promise<ApiTransportResponse>(done => { resolve = done; });
  return { promise, resolve };
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
  const session = fixtureSession('s', 't', { nativeThreadId: 'thread' });
  const turn = { ...sessionTurn('s', 'turn-1', 'completed'), userItemId: 1, hasForkAnchor: true };
  const data = sessionPage(session, [sessionItem('s', 1, 'original', 'user')]);
  const initial = { ...data, turns: [turn], lastTurn: turn, capabilities: { ...data.capabilities!, supportsRollback: true } };
  const reads = { history: Promise.resolve(sessionReply(initial)), run: Promise.resolve(sessionReply(initial)),
    control: deferredResponse() };
  const transport: ApiTransportPort = { send: async request => {
    if (request.method === 'POST') return reads.control.promise;
    if (!request.path.includes('/items?')) return sessionReply([]);
    return request.path.includes('limit=60') ? reads.history : reads.run;
  } };
  let visit = 0;
  const { result, rerender } = renderHook(() => ({
    store: useConversationStore(transport, unauthorized, {
      id: 't', cardId: 's', title: 'Track', provider: 'codex', kind: 'agent', isLead: true, state: 'idle', updatedAt: 1, cardTitle: null,
    }, { rows: [], rememberOn: 't' }), registry: useConversationCommands(),
  }), { wrapper: ({ children }) => <QueryClientProvider client={client}><ConversationProvider>
    <ConnectionStatusScope key={visit} value={{ connected: true, label: '', detail: '' }}>{children}</ConnectionStatusScope>
  </ConversationProvider></QueryClientProvider> });
  await waitFor(() => expect(result.current.store.undoTargets.size).toBe(1));
  expect(result.current.registry.rememberedTurnsOf('s')).toHaveLength(1);
  return { client, result, reads, initial, session, turn, transport, unauthorized, remount: () => { visit++; rerender(); } };
}

it('does not overlay a cached run or its delayed refresh onto a newer rollback page', async () => {
  const { client, result, reads, initial, session, turn } = await mount();
  reads.history = Promise.resolve(sessionReply({ ...initial, session: { ...session, epoch: 2 },
    turns: [{ ...turn, supersededByEpoch: 2, hasForkAnchor: false }] }));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.conversationHistory('s') }); });
  await waitFor(() => expect(result.current.store.turns).toHaveLength(0));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.plannerRun('s') }); });
  expect(result.current.store.turns).toHaveLength(0);
  expect(result.current.store.sessionTurns?.[0].hasForkAnchor).toBe(false);
  expect(result.current.store.lastTurn).toBeNull();
  client.clear();
});

it('holds back old history when a newer run arrives first', async () => {
  const { client, result, reads, initial, session } = await mount();
  act(() => { client.setQueryData(queryKeys.sessionLive('s'), { sessionId: 's', turnId: 'turn-1', updatedAtMs: 1,
    textSegments: [{ sequence: 1, offset: 0, text: 'Old stream' }], tools: [] }); });
  await waitFor(() => expect(result.current.store.turns).toHaveLength(2));
  reads.run = Promise.resolve(sessionReply({ ...initial, session: { ...session, epoch: 2 }, turns: [], lastTurn: null }));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.plannerRun('s') }); });
  await waitFor(() => expect(result.current.store.historyReady).toBe(false));
  expect(result.current.store.turns).toHaveLength(0);
  expect(result.current.registry.rememberedTurnsOf('s')).toHaveLength(0);
  client.clear();
});

it('clears remembered turns and previews on Undo even when replacement history fails', async () => {
  const { client, result, reads, session } = await mount();
  const preview = queryKeys.sessionPreview('s');
  client.setQueryData(preview, 'original');
  const held = deferredResponse();
  reads.history = reads.run = held.promise;
  act(() => result.current.store.recover(result.current.store.undoTargets.get(1)!));
  act(() => { reads.control.resolve(sessionReply({ ...session, epoch: 2 })); });
  await waitFor(() => expect(result.current.store.historyReady).toBe(false));
  expect(result.current.store.turns).toHaveLength(0);
  expect(result.current.registry.rememberedTurnsOf('s')).toHaveLength(0);
  expect(client.getQueryData(preview)).toBeUndefined();
  act(() => { held.resolve({ status: 503, statusText: 'Unavailable', body: {} }); });
  await waitFor(() => expect(result.current.store.historyError).not.toBeNull());
  expect(result.current.store.turns).toHaveLength(0);
  client.clear();
});

it('does not revive a persisted live reply when Undo clears history and replacement reads fail', async () => {
  const { client, result, reads, initial, session, turn } = await mount();
  const text = 'Old reply';
  const activeTurn = sessionTurn(session.id);
  reads.run = Promise.resolve(sessionReply({ ...sessionPage({ ...session, status: 'running' }, [], activeTurn),
    activity: { turnId: turn.id, sequence: 1, reset: false, truncated: false, events: [], text,
      textSegments: [{ sequence: 1, offset: 0, length: text.length }] } }));
  const refreshRun = () => client.invalidateQueries({ queryKey: queryKeys.plannerRun(session.id) });
  await act(async () => { await refreshRun(); });
  const live = () => result.current.store.turns.some(entry => entry.id.startsWith('live-turn-'));
  await waitFor(() => expect(live()).toBe(true));
  const liveKey = queryKeys.sessionLive(session.id);
  act(() => { client.setQueryData(liveKey, { sessionId: session.id, turnId: turn.id, updatedAtMs: 1,
    textSegments: [{ sequence: 1, offset: 0, text }], tools: [] }); });
  const assistant = { ...sessionItem(session.id, 2, text), payload: { sequence: 1, text } };
  reads.history = Promise.resolve(sessionReply({ ...initial, items: [...initial.items, assistant] }));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.conversationHistory(session.id) }); });
  await waitFor(() => expect(live()).toBe(false));
  expect(result.current.store.turns).toHaveLength(2);
  reads.run = Promise.resolve(sessionReply(initial));
  await act(async () => { await refreshRun(); });
  await waitFor(() => expect(result.current.store.undoTargets.size).toBe(1));

  const held = deferredResponse();
  reads.history = reads.run = held.promise;
  act(() => result.current.store.recover(result.current.store.undoTargets.get(1)!));
  act(() => { reads.control.resolve(sessionReply({ ...session, epoch: 2 })); });
  await waitFor(() => expect(result.current.store.historyReady).toBe(false));
  expect(result.current.store.turns).toEqual([]);
  expect(client.getQueryData(liveKey)).toBeUndefined();
  act(() => { held.resolve({ status: 503, statusText: 'Unavailable', body: {} }); });
  await waitFor(() => expect(result.current.store.historyError).not.toBeNull());
  expect(result.current.store.turns).toEqual([]);
  client.clear();
});

it.each(['Undo', 'session.updated'])('refreshes a mounted session preview immediately after %s', async source => {
  const { client, result, reads, session, transport, unauthorized } = await mount();
  const preview = render(<QueryClientProvider client={client}>
    <SessionReferencePreview transport={transport} unauthorized={unauthorized} target={{ sessionId: session.id }} />
  </QueryClientProvider>);
  await preview.findByText(/original/);
  const updated = { ...session, epoch: 2 };
  reads.run = reads.history = Promise.resolve(sessionReply(sessionPage(updated, [sessionItem(session.id, 3, 'replacement')])));
  if (source === 'Undo') {
    act(() => result.current.store.recover(result.current.store.undoTargets.get(1)!));
    act(() => { reads.control.resolve(sessionReply(updated)); });
  } else {
    const plan = invalidationPlanFor({ ev: 'session.updated', data: { track_id: session.trackId, session: updated } });
    act(() => applyEventEffects(client, [
      { type: 'write-through', writes: plan.writeThrough }, { type: 'invalidate', keys: plan.invalidate },
    ]));
  }
  await preview.findByText(/replacement/);
  expect(preview.queryByText(/original/)).toBeNull();
  client.clear();
});

it.each([{ rollbackFloorTurnIndex: 1 }, { rollbackStartsEmpty: false }])('suppresses Undo when history has newer compact facts %j', async change => {
  const { client, result, reads, initial } = await mount();
  reads.history = Promise.resolve(sessionReply({ ...initial, capabilities: { ...initial.capabilities, ...change } }));
  await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.conversationHistory('s') }); });
  await waitFor(() => expect(result.current.store.undoTargets.size).toBe(0));
  client.clear();
});

it('releases compact on ACK but suppresses Undo across remounts until the run catches up', async () => {
  const { client, result, reads, initial, session, remount } = await mount();
  const held = deferredResponse();
  reads.run = reads.history = held.promise;
  act(() => result.current.store.compact());
  await waitFor(() => expect(result.current.store.compacting).toBe(true));
  const updated = { ...session, updatedAtMs: session.updatedAtMs + 1 };
  act(() => { reads.control.resolve(sessionReply(updated)); });
  await waitFor(() => expect(result.current.store.compacting).toBe(false));
  expect(result.current.store.undoTargets.size).toBe(0);
  const registry = result.current.registry;
  remount();
  expect(result.current.registry).toBe(registry);
  expect(result.current.store.sendBlocked).toBe(false);
  expect(result.current.store.undoTargets.size).toBe(0);
  act(() => { held.resolve(sessionReply({ ...initial, session: updated })); });
  await waitFor(() => expect(result.current.store.undoTargets.size).toBe(1));
  client.clear();
});
