import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { invalidationPlanFor } from '../../../../core/events/invalidation-plan.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { ConnectionStatusScope } from '../providers/connection-status.tsx';
import { SessionReferencePreview } from '../router/session-reference.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionInput, sessionItem, sessionPage, sessionReply, sessionTurn } from '../router/conversation-session-data.ts';
import { fixtureSession } from '../router/session-contract-fixture.ts';
import { ConversationProvider, useConversationCommands } from './public.tsx';
import { useConversationStore } from './store.ts';

afterEach(() => { cleanup(); vi.useRealTimers(); });

function deferredResponse() {
  let resolve!: (value: ApiTransportResponse) => void;
  const promise = new Promise<ApiTransportResponse>(done => { resolve = done; });
  return { promise, resolve };
}

async function mount({ failedSecond = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
  const session = fixtureSession('s', 't', { nativeThreadId: 'thread' });
  const turn = { ...sessionTurn('s', 'turn-1', 'completed'), userItemId: 1, hasForkAnchor: true };
  const second = { ...sessionTurn('s', 'turn-2', 'failed'), userItemId: 2, turnIndex: 2, errorText: 'boom' };
  const turns = failedSecond ? [turn, second] : [turn];
  const data = sessionPage(session, turns.map(t => sessionItem('s', t.userItemId, t === turn ? 'original' : 'second', 'user', t.id)));
  const initial = { ...data, turns, lastTurn: turns.at(-1)!, capabilities: { ...data.capabilities!, supportsRollback: true } };
  const reads = { history: Promise.resolve(sessionReply(initial)), run: Promise.resolve(sessionReply(initial)),
    control: deferredResponse() };
  const writes: unknown[] = [];
  const transport: ApiTransportPort = { send: async request => {
    if (request.method !== 'GET') writes.push(request.body);
    if (request.path.endsWith('/messages')) return sessionReply(sessionInput('s', 'input-3'));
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
  await waitFor(() => expect(result.current.store.undoTargets.size).toBe(turns.length));
  expect(result.current.registry.rememberedTurnsOf('s')).toHaveLength(turns.length);
  return { client, result, reads, writes, initial, session, turn, transport, unauthorized, remount: () => { visit++; rerender(); } };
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

const refusedUndo = { status: 409, statusText: 'Conflict', body: { code: 'conflict', error: 'Undo refused' } };

it('hides history and refills immediately across remounts, blocking overlapping mutations but allowing send', async () => {
  const { client, result, reads, writes, remount, session } = await mount();
  const { store, registry } = result.current;
  const undo = store.undoTargets.get(1)!;
  act(() => store.recover(undo, () => registry.editComposer('s', draft => ({ ...draft, text: 'original' }))));
  expect(result.current.store.turns).toEqual([]);
  expect(result.current.store.lastTurn).toBeNull();
  expect(registry.composerOf('s').text).toBe('original');
  remount();
  expect(result.current.store.turns).toEqual([]);
  expect(registry.rememberedTurnsOf('s')).toHaveLength(1);
  expect(result.current.store).toMatchObject({ sendBlocked: false, composerBlocked: false,
    manualCompactSupported: false, modelChangeDisabled: true, permissionChangeDisabled: true });
  expect(result.current.store.undoTargets.size).toBe(0);
  await act(async () => {
    for (const pane of [store, result.current.store]) {
      pane.recover(undo);
      pane.recover('reset_context');
      pane.compact();
      pane.setModel({ model: 'other', reasoning_effort: null });
      await pane.setPermissionMode('other');
    }
  });
  act(() => { expect(result.current.store.send('s', 'replacement', [], true)).not.toBeNull(); });
  expect(result.current.store.turns).toMatchObject([{ text: 'replacement' }]);
  expect(writes).toEqual([undo]);
  const updated = { ...session, epoch: 2 };
  const held = deferredResponse();
  reads.history = held.promise;
  reads.run = Promise.resolve(sessionReply(sessionPage(updated)));
  act(() => reads.control.resolve(sessionReply(updated)));
  await waitFor(() => expect(result.current.store.historyReady).toBe(false));
  await waitFor(() => expect(writes).toEqual([undo, { content: 'replacement', expectedEpoch: 2, mode: 'default' }]));
  expect(result.current.store.turns).toMatchObject([{ text: 'replacement' }]);
  act(() => held.resolve(sessionReply(sessionPage(updated, [sessionItem('s', 3, 'replacement', 'user', 'next')]))));
  await waitFor(() => expect(registry.outboxOf('s')).toEqual([]));
  expect(result.current.store.turns).toMatchObject([{ text: 'replacement' }]);
  client.clear();
});

it('restores history and the unsent replacement on refusal without allowing Retry on epoch 1', async () => {
  const { client, result, reads, writes } = await mount();
  const { store, registry } = result.current;
  act(() => store.recover(store.undoTargets.get(1)!));
  act(() => { expect(result.current.store.send('s', 'edited', [], true)).not.toBeNull(); });
  expect(result.current.store.turns).toMatchObject([{ text: 'edited' }]);
  act(() => reads.control.resolve(refusedUndo));
  await waitFor(() => expect(result.current.store.actionError).toBe('Undo refused'));
  expect(result.current.store.turns).toMatchObject([{ text: 'original' }]);
  expect(result.current.store.failedSend).toBeNull();
  expect(registry.outboxOf('s')).toEqual([]);
  expect(writes).toEqual([store.undoTargets.get(1)]);
  expect(registry.composerOf('s').text).toBe('edited');
  client.clear();
});

it('restores a refused Undo in the remounted pane and keeps edits made while waiting', async () => {
  const { client, result, reads, remount } = await mount();
  act(() => { client.setQueryData(queryKeys.sessionLive('s'), { sessionId: 's', turnId: 'turn-1', updatedAtMs: 1,
    textSegments: [{ sequence: 1, offset: 0, text: 'Old stream' }], tools: [] }); });
  await waitFor(() => expect(result.current.store.turns).toHaveLength(2));
  const { store, registry } = result.current;
  act(() => store.recover(store.undoTargets.get(1)!));
  expect(result.current.store.turns).toEqual([]);
  remount();
  act(() => { registry.editComposer('s', draft => ({ ...draft, text: 'new draft' })); });
  expect(result.current.store.turns).toEqual([]);
  act(() => reads.control.resolve(refusedUndo));
  await waitFor(() => expect(result.current.store.turns[0]).toMatchObject({ text: 'original' }));
  expect(registry.composerOf('s').text).toBe('new draft');
  expect(result.current.store.actionError).toBe('Undo refused');
  client.clear();
});

it('retries a 503 after Undo with the same key and acknowledged epoch', async () => {
  const { client, result, reads, transport, session } = await mount();
  const { store } = result.current;
  const updated = { ...session, epoch: 2 };
  reads.history = reads.run = Promise.resolve(sessionReply(sessionPage(updated)));
  const send = transport.send.bind(transport);
  const messages: { key?: string; body: unknown }[] = [];
  let unavailable = true;
  transport.send = async request => {
    if (request.path.endsWith('/messages')) {
      messages.push({ key: request.headers?.['Idempotency-Key'], body: request.body });
      if (unavailable) return { status: 503, statusText: 'Unavailable', body: {} };
    }
    return send(request);
  };
  act(() => store.recover(store.undoTargets.get(1)!));
  act(() => { expect(result.current.store.send('s', 'edited', [], true)).not.toBeNull(); });
  vi.useFakeTimers();
  await act(async () => {
    reads.control.resolve(sessionReply(updated));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  vi.useRealTimers();
  const failed = result.current.store.failedSend!;
  expect(failed.target?.epoch).toBe(2);
  const attempts = messages.length;
  expect(attempts).toBeGreaterThan(0);
  unavailable = false;
  act(() => { expect(result.current.store.retrySend(failed.key)).toBe(true); });
  await waitFor(() => expect(messages).toHaveLength(attempts + 1));
  for (const message of messages) expect(message).toMatchObject({ key: failed.key, body: { expectedEpoch: 2, content: 'edited' } });
  client.clear();
});

it('projects the last kept turn during Undo and restores the failed turn on refusal', async () => {
  const { client, result, reads, turn } = await mount({ failedSecond: true });
  const { store } = result.current;
  expect(store.lastTurn).toMatchObject({ status: 'failed', errorText: 'boom' });
  act(() => store.recover(store.undoTargets.get(2)!));
  expect(result.current.store.lastTurn).toEqual(turn);
  act(() => reads.control.resolve(refusedUndo));
  await waitFor(() => expect(result.current.store.lastTurn).toEqual(store.lastTurn));
  client.clear();
});

it.each([false, true])('keeps the Undo prefix across remount until history arrives (queued send: %s)', async queued => {
  const { client, result, reads, session, turn, remount } = await mount({ failedSecond: true });
  const { store, registry } = result.current;
  const held = deferredResponse();
  reads.history = reads.run = held.promise;
  act(() => store.recover(store.undoTargets.get(2)!));
  expect(result.current.store.turns).toMatchObject([{ text: 'original' }]);
  if (queued) act(() => { expect(result.current.store.send('s', 'new', [], true)).not.toBeNull(); });
  const updated = { ...session, epoch: 2 };
  act(() => reads.control.resolve(sessionReply(updated)));
  await waitFor(() => expect(result.current.store).toMatchObject({ recovering: false, historyReady: false }));
  const expectPrefix = () => {
    expect(registry.rememberedTurnsOf('s')).toEqual([]);
    expect(result.current.store.turns).toMatchObject(queued ? [{ text: 'original' }, { text: 'new' }] : [{ text: 'original' }]);
    expect(result.current.store.lastTurn).toEqual(turn);
  };
  expectPrefix();
  remount();
  expectPrefix();
  const next = { ...sessionTurn('s', 'turn-3', 'completed'), epoch: 2, turnIndex: 3, userItemId: 3 };
  act(() => held.resolve(sessionReply({ ...sessionPage(updated, [
    sessionItem('s', 1, 'original', 'user'), sessionItem('s', 3, 'new', 'user', 'turn-3'),
  ]), turns: [turn, next], lastTurn: next })));
  await waitFor(() => expect(result.current.store.historyReady).toBe(true));
  await waitFor(() => expect(result.current.store.lastTurn).toEqual(next));
  expect(registry.outboxOf('s')).toEqual([]);
  expect(result.current.store.turns).toMatchObject([{ text: 'original' }, { text: 'new', sessionTurnId: 'turn-3' }]);
  client.clear();
});
