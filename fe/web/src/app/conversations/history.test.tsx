import { sessionItem,sessionPage } from '../router/conversation-session-data.ts';
import { fixtureSession } from '../router/session-contract-fixture.ts';
// @vitest-environment jsdom
import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { act,cleanup,renderHook,waitFor } from '@testing-library/react';
import { createElement,type ReactNode } from 'react';
import { afterEach,expect,it } from 'vitest';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { conversationHistoryQueryOptions as pageOptions } from '../providers/conversation-queries.ts';
import { latestHistory as applyLatestPage,earlierReadingPosition,historyRows,mergeObservedTurns,observedWindow as observePage,patchHistoryTurns,useTranscriptHistory,useTranscriptReads,type History } from './history.ts';

import type { ConversationCursor } from '../../../../core/domain/presentation-types.ts';
import { buildConversationTranscript, conversationItemsOperation } from '../../../../core/domain/conversation-display.ts';
import type { ConversationDisplayItem,ConversationPage } from '../../../../core/domain/conversation-display.ts';
type Row = ConversationDisplayItem;
function cursor(position: number): ConversationCursor {
  return { contract: 'conversation_v1', source: 'presentation', card_id: 'card', position };
}
function rows(first: number, count = 60): Row[] {
  return Array.from({ length: count }, (_, i) => ({ cursor: cursor(first + i), source: { kind: 'entry',
    entry: { id: String(first + i), author: 'agent', text: '', atMs: first + i } } }));
}
function page(items: Row[]): ConversationPage {
  return { contract: 'conversation_v1', source: 'historical_raw', items,
    next_cursor: items.length < 60 ? null : items[0].cursor };
}
const latestHistory = (previous: History | undefined, items: Row[]) => applyLatestPage(previous, page(items));
const observedWindow = <P extends Parameters<typeof observePage>[1]>(items: Row[], position: P) => observePage(page(items), position);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function setup() {
  const paths: string[] = [];
  let newest = rows(61);
  let earlier = rows(1);
  let earlierFails = false;
  let held: ReturnType<typeof deferred<Row[]>> | null = null;
  const options = pageOptions({ send: async request => {
    paths.push(request.path);
    if (earlierFails && new URL(request.path, 'http://fixture').searchParams.has('beforeId')) {
      return { status: 503, statusText: 'Unavailable', body: { error: 'history expired' } };
    }
    const body = !new URL(request.path, 'http://fixture').searchParams.has('beforeId') ? newest : await (held?.promise ?? earlier);
    return { status: 200, statusText: 'OK', body: sessionPage(fixtureSession('card', 'track'),
      [...(body.length === 60 ? [sessionItem('card', body[0].cursor.position - 1, '')] : []),
        ...body.map(row => sessionItem('card', row.cursor.position, ''))]) };
  } }, 'card', createUnauthorizedChannel({ enqueue: task => task() }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let sequence = 0;
  const nextRead = () => ++sequence;
  const mount = () => renderHook(() => {
    const reads = useTranscriptReads(nextRead);
    return { history: useTranscriptHistory(reads.track(options), true, reads), reads };
  }, { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) });
  const view = mount();
  return { ...view, mount, client, paths, key: options.queryKey,
    newest: (value: Row[]) => { newest = value; }, earlier: (value: Row[]) => { earlier = value; earlierFails = false; }, failEarlier: () => { earlierFails = true; },
    hold: () => { held = deferred<Row[]>(); return held; } };
}
afterEach(cleanup);

it('refreshes latest facts with two cached windows without replaying old HTTP and preserves the earlier read fence', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const before = view.result.current.reads.startOf(view.result.current.history.data);
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); expect(view.result.current.history.loadEarlier()).toBe(false); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(120));
  expect(view.result.current.reads.startOf(view.result.current.history.data)).toBe(before);
  const older = view.result.current.history.data!.retained[0].rows;
  view.newest(rows(62));
  await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
  await waitFor(() => expect(historyRows(view.result.current.history.data).map(row => row.cursor.position)).toEqual(rows(1, 121).map(row => row.cursor.position)));
  expect(historyRows(view.result.current.history.data)[0]).toBe(older[0]);
  expect(view.paths.map(path => { const value = new URL(path, 'http://test').searchParams.get('beforeId'); return value === null ? null : cursor(Number(value)); })).toEqual([null, cursor(61), null]);
  expect(view.result.current.reads.startOf(view.result.current.history.data)).toBeGreaterThan(before);
  view.client.clear();
});

it('fills a rollover gap only on input and then continues at the retained oldest cursor', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  view.newest(rows(181));
  await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(120));
  expect(view.result.current.history.earlier.cursor).toBe(181);
  expect(view.paths).toHaveLength(2);
  // Sparse row ids: read through an actual overlap rather than assuming adjacent ids prove continuity.
  view.earlier(rows(120));
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(179));
  expect(view.result.current.history.earlier.cursor).toBe(61);
  view.client.clear();
});

it('discards an earlier response superseded by an equal-payload latest read', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const held = view.hold();
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(view.paths).toHaveLength(2));
  await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
  await waitFor(() => expect(view.result.current.history.isFetching).toBe(false));
  expect(view.result.current.history.earlier.pending).toBe(false);
  act(() => { held.resolve(rows(1)); });
  await waitFor(() => expect(view.result.current.history.earlier.pending).toBe(false));
  expect(historyRows(view.result.current.history.data)).toHaveLength(60);
  view.client.clear();
});

it('surfaces a failed v1 earlier read and retries only on explicit input', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  view.failEarlier();
  act(() => { view.result.current.history.loadEarlier(); });
  await waitFor(() => expect(view.result.current.history.earlier.failed).toBe(true));
  expect(view.result.current.history.error).toMatchObject({ failure: { status: 503 } });
  expect(view.paths).toHaveLength(2);
  view.earlier(rows(1));
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(120));
  expect(view.result.current.history.error).toBeNull();
  view.client.clear();
});

it('applies latest interval edits and deletions without duplicate or unordered rows', () => {
  const previous: History = { latest: observedWindow(rows(61), { kind: 'latest' }), retained: [observedWindow(rows(1), { kind: 'before', cursor: cursor(61) })] };
  const latest = rows(62, 61).filter(row => row.cursor.position !== 100).map(row => row.cursor.position === 101 ? { ...row, source: { ...row.source, ...(row.source.kind === 'entry' ? { entry: { ...row.source.entry, text: 'edited' } } : {}) } } : row);
  const data = latestHistory(previous, latest);
  const result = historyRows(data);
  expect(result.map(row => row.cursor.position)).toEqual(rows(1, 122).filter(row => row.cursor.position !== 100).map(row => row.cursor.position));
  expect(JSON.stringify(result.find(row => row.cursor.position === 101))).toContain('edited');
  expect(earlierReadingPosition(data)).toEqual({ kind: 'before', cursor: cursor(1) });
  expect(historyRows(latestHistory(data, []))).toEqual([]);
  expect(historyRows(latestHistory(data, rows(10, 3))).map(row => row.cursor.position)).toEqual([10, 11, 12]);
});

it('bounds retained snapshots by loaded windows through repeated one-row rollovers', () => {
  let data: History = { latest: observedWindow(rows(61), { kind: 'latest' }), retained: [observedWindow(rows(1), { kind: 'before', cursor: cursor(61) })] };
  for (let first = 62; first <= 110; first++) data = latestHistory(data, rows(first));
  expect(data.retained).toHaveLength(1);
  expect(data.retained[0].rows.length).toBeGreaterThan(60);
  expect(data.retained[0].coverage.lower).toEqual({ kind: 'from', cursor: cursor(1) });
  expect(historyRows(data).map(row => row.cursor.position)).toEqual(rows(1, 169).map(row => row.cursor.position));
  expect(earlierReadingPosition(data)).toEqual({ kind: 'before', cursor: cursor(1) });
});

it.each([0, 3])('records the actual earlier short response as read-to-start (%i rows)', async count => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const latestRead = view.result.current.reads.startOf(view.result.current.history.data);
  view.earlier(rows(10, count));
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(view.result.current.history.earlier.cursor).toBeNull());
  expect(view.result.current.history.data?.retained[0].coverage).toEqual({
    upper: { kind: 'before', cursor: cursor(61) }, lower: { kind: 'start' },
  });
  expect(historyRows(view.result.current.history.data).map(row => row.cursor.position)).toEqual([...rows(10, count), ...rows(61)].map(row => row.cursor.position));
  expect(view.result.current.reads.startOf(view.result.current.history.data)).toBe(latestRead);
  expect(view.paths).toHaveLength(2);
  view.client.clear();
});

it.each(['replay'] as const)('expires retained windows and a pending old cursor on %s', async kind => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  act(() => { view.result.current.history.loadEarlier(); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(120));
  const held = view.hold();
  act(() => { view.result.current.history.loadEarlier(); });
  await waitFor(() => expect(view.paths).toHaveLength(3));
  // Still a full latest page: reset must expire older rows even when a short page cannot prove it.
  view.newest(rows(181));
  act(() => {
    expect(kind).toBe('replay');
    applyEventEffects(view.client, [{ type: 'invalidate', keys: null }]);
  });
  await waitFor(() => expect(historyRows(view.result.current.history.data).map(row => row.cursor.position)).toEqual(rows(181).map(row => row.cursor.position)));
  act(() => { held.resolve(rows(1)); });
  await waitFor(() => expect(view.result.current.history.earlier.pending).toBe(false));
  expect(historyRows(view.result.current.history.data).map(row => row.cursor.position)).toEqual(rows(181).map(row => row.cursor.position));
  view.client.clear();
});

it('retires an old cursor error when a real latest read supersedes it without replaying that cursor', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  view.failEarlier();
  act(() => { view.result.current.history.loadEarlier(); });
  await waitFor(() => expect(view.result.current.history.earlier.failed).toBe(true));
  view.newest(rows(181));
  await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
  await waitFor(() => expect(view.result.current.history.earlier.cursor).toBe(181));
  expect(view.result.current.history.error).toBeNull();
  expect(view.result.current.history.earlier.failed).toBe(false);
  expect(view.paths.map(path => { const value = new URL(path, 'http://test').searchParams.get('beforeId'); return value === null ? null : cursor(Number(value)); })).toEqual([null, cursor(61), null]);
  view.client.clear();
});

it('keeps a remounted owner’s equal latest read ahead of an earlier response from the old owner', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const held = view.hold();
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(view.paths).toHaveLength(2));
  view.unmount();
  const reopened = view.mount();
  await waitFor(() => expect(view.paths).toHaveLength(3));
  await waitFor(() => expect(reopened.result.current.history.isFetching).toBe(false));
  act(() => { held.resolve(rows(1)); });
  await waitFor(() => expect(view.client.isMutating()).toBe(0));
  expect(historyRows(reopened.result.current.history.data)).toHaveLength(60);
  expect(view.paths.map(path => { const value = new URL(path, 'http://test').searchParams.get('beforeId'); return value === null ? null : cursor(Number(value)); })).toEqual([null, cursor(61), null]);
  reopened.unmount(); view.client.clear();
});

it.each([false, true])('allows current-window input after latest supersession (old request settled: %s)', async settled => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const held = view.hold();
  act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
  await waitFor(() => expect(view.paths).toHaveLength(2));
  view.newest(rows(181));
  await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
  await waitFor(() => expect(view.result.current.history.earlier.cursor).toBe(181));
  expect(view.result.current.history.isFetching).toBe(false);
  if (settled) { held.resolve(rows(1)); await waitFor(() => expect(view.client.isMutating()).toBe(0)); }
  let admitted = false;
  act(() => { admitted = view.result.current.history.loadEarlier(); });
  held.resolve(rows(1));
  await waitFor(() => expect(view.client.isMutating()).toBe(0));
  view.unmount(); view.client.clear();
  expect(admitted).toBe(true);
});

// Exercise the actual shared mutation cache with independent read owners, including
// owners that did not number the snapshot currently stored by the other observer.
it('serializes one effective window across observers and shares pending/error/retry state', async () => {
  const view = setup();
  await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
  const sibling = view.mount();
  await waitFor(() => expect(view.paths).toHaveLength(2));
  await waitFor(() => expect(sibling.result.current.history.isFetching).toBe(false));
  const held = view.hold();
  act(() => {
    expect(view.result.current.history.loadEarlier()).toBe(true);
    expect(sibling.result.current.history.loadEarlier()).toBe(false);
    expect(view.result.current.history.loadEarlier()).toBe(false);
  });
  await waitFor(() => expect(view.paths).toHaveLength(3));
  await waitFor(() => expect(sibling.result.current.history.earlier.pending).toBe(true));
  act(() => { held.reject(new Error('current earlier failed')); });
  await waitFor(() => expect(sibling.result.current.history.error?.message).toBe('Transport request failed'));
  expect(view.result.current.history.earlier.failed).toBe(true);
  const retry = view.hold();
  act(() => {
    expect(sibling.result.current.history.loadEarlier()).toBe(true);
    expect(view.result.current.history.loadEarlier()).toBe(false);
  });
  await waitFor(() => expect(view.paths).toHaveLength(4));
  await waitFor(() => expect(view.result.current.history.earlier.pending).toBe(true));
  expect(view.result.current.history.error).toBeNull();
  const fence = sibling.result.current.reads.startOf(sibling.result.current.history.data);
  act(() => { retry.resolve(rows(1)); });
  await waitFor(() => expect(historyRows(view.result.current.history.data)).toHaveLength(120));
  expect(sibling.result.current.reads.startOf(sibling.result.current.history.data)).toBe(fence);
  expect(sibling.result.current.history.error).toBeNull();
  sibling.unmount(); view.unmount(); view.client.clear();
});

it.each(['rollover', 'equal', 'remount', 'reset', 'ABA'] as const)(
  'admits one new page after %s while rejecting obsolete completion and error', async transition => {
    const view = setup();
    await waitFor(() => expect(view.result.current.history.isSuccess).toBe(true));
    const old = view.hold();
    act(() => { expect(view.result.current.history.loadEarlier()).toBe(true); });
    await waitFor(() => expect(view.paths).toHaveLength(2));
    let current = view;
    if (transition === 'remount') {
      view.unmount();
      current = { ...view, ...view.mount() };
      await waitFor(() => expect(view.paths).toHaveLength(3));
      await waitFor(() => expect(current.result.current.history.isFetching).toBe(false));
    } else {
      if (transition !== 'equal') view.newest(rows(181));
      await act(async () => {
        if (transition === 'reset') await view.client.resetQueries({ queryKey: view.key });
        else await view.client.invalidateQueries({ queryKey: view.key });
      });
      if (transition === 'ABA') {
        view.newest(rows(61));
        await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
      }
    }
    await waitFor(() => expect(current.result.current.history.earlier.pending).toBe(false));
    const snapshot = current.result.current.history.data;
    const cursor = current.result.current.history.earlier.cursor!;
    const fence = current.result.current.reads.startOf(snapshot);
    expect(current.result.current.history.earlier.pending).toBe(false);
    expect(current.result.current.history.error).toBeNull();
    const active = view.hold();
    const before = view.paths.length;
    act(() => {
      expect(current.result.current.history.loadEarlier()).toBe(true);
      expect(current.result.current.history.loadEarlier()).toBe(false);
    });
    await waitFor(() => expect(view.paths).toHaveLength(before + 1));
    await waitFor(() => expect(current.result.current.history.earlier.pending).toBe(true));
    // A stale success must neither publish a snapshot nor release the active lock.
    act(() => { old.resolve(rows(1)); });
    await waitFor(() => expect(view.client.isMutating()).toBe(1));
    expect(current.result.current.history.data).toBe(snapshot);
    expect(current.result.current.reads.startOf(snapshot)).toBe(fence);
    expect(current.result.current.history.earlier.pending).toBe(true);
    act(() => { expect(current.result.current.history.loadEarlier()).toBe(false); });
    act(() => { active.resolve(rows(cursor - 60)); });
    await waitFor(() => expect(current.result.current.history.earlier.pending).toBe(false));
    expect(current.result.current.reads.startOf(current.result.current.history.data)).toBe(fence);
    expect(historyRows(current.result.current.history.data).map(row => row.cursor.position)).toContain(cursor - 60);

    // Now retire another request, admit its successor, and reject the obsolete HTTP.
    const staleError = view.hold();
    act(() => { expect(current.result.current.history.loadEarlier()).toBe(true); });
    await waitFor(() => expect(view.client.isMutating()).toBe(1));
    await act(async () => { await view.client.invalidateQueries({ queryKey: view.key }); });
    await waitFor(() => expect(current.result.current.history.earlier.pending).toBe(false));
    const latest = current.result.current.history.data;
    const latestFence = current.result.current.reads.startOf(latest);
    expect(current.result.current.history.earlier.pending).toBe(false);
    const successor = view.hold();
    act(() => { expect(current.result.current.history.loadEarlier()).toBe(true); });
    await waitFor(() => expect(view.client.isMutating()).toBe(2));
    act(() => { staleError.reject(new Error('obsolete earlier failed')); });
    await waitFor(() => expect(view.client.isMutating()).toBe(1));
    expect(current.result.current.history.data).toBe(latest);
    expect(current.result.current.reads.startOf(latest)).toBe(latestFence);
    expect(current.result.current.history.error).toBeNull();
    expect(current.result.current.history.earlier.failed).toBe(false);
    expect(current.result.current.history.earlier.pending).toBe(true);
    act(() => { expect(current.result.current.history.loadEarlier()).toBe(false); });
    act(() => { successor.resolve([]); });
    await waitFor(() => expect(view.client.isMutating()).toBe(0));
    expect(current.result.current.reads.startOf(current.result.current.history.data)).toBe(latestFence);
    current.unmount(); view.client.clear();
  },
);

it.each([{ epoch: 2, provider: 'a' }, { epoch: 1, provider: 'b' }])('drops retained pages on thread change %j', next => {
  const current = { epoch: 1, provider: 'a' };
  const first = applyLatestPage(undefined, { ...page(rows(1)), ...current });
  const second = applyLatestPage(first, { ...page(rows(61)), ...current });
  const third = applyLatestPage(second, { ...page(rows(121)), ...current });
  expect(historyRows(third)).toHaveLength(180);
  expect(applyLatestPage(third, { ...page(rows(122)), ...next }).retained).toEqual([]);
});

it('retains observed terminal turn completion timestamps across overlapping compaction and stale retained rollover', () => {
  const turn = (id: string, turnIndex: number, status: string, completedAtMs: number | null) => ({
    id, sessionId: 'ses_1', turnIndex, epoch: 1, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user', status, startedAtMs: 1000, completedAtMs,
  });
  const t1 = turn('trn_1', 1, 'completed', 2000);
  const t2Running = turn('trn_2', 2, 'running', null);
  const t2Completed = turn('trn_2', 2, 'completed', 5000);
  const t3Running = turn('trn_3', 3, 'running', null);

  // Overlapping windows compact into one retained window while preserving earlier turns' timestamps.
  const first = applyLatestPage(undefined, { ...page(rows(1)), turns: [t1, t2Running] });
  const overlapping = applyLatestPage(first, { ...page(rows(31)), turns: [t1, t2Completed] });
  const compacted = applyLatestPage(overlapping, { ...page(rows(121)), turns: [t3Running] });
  expect(compacted.retained).toHaveLength(1);
  expect(compacted.retained[0]?.turns?.find(entry => entry.id === 'trn_1')?.completedAtMs).toBe(2000);
  expect(compacted.retained[0]?.turns?.find(entry => entry.id === 'trn_2')?.completedAtMs).toBe(5000);

  // Patching a newly confirmed terminal turn from a run response updates cached history in place
  // without replacing latest.page identity, so rollover and reopen keep t2's completion timestamp.
  const patched = patchHistoryTurns(first, [t2Completed])!;
  expect(patched.latest.page).toBe(first.latest.page);
  expect(patchHistoryTurns(patched, [t2Completed])).toBe(patched);
  const rolledOver = applyLatestPage(patched, { ...page(rows(121)), turns: [t3Running] });
  expect(rolledOver.retained[0]?.turns?.find(entry => entry.id === 'trn_2')).toMatchObject({ status: 'completed', completedAtMs: 5000 });

  // Stale snapshots arriving after a confirmed terminal observation also refuse to downgrade t2.
  const noDowngrade = mergeObservedTurns([t2Completed], [t2Running]);
  expect(noDowngrade.find(entry => entry.id === 'trn_2')).toMatchObject({ status: 'completed', completedAtMs: 5000 });
});

it.each(['earlier', 'later'])('matches a result in the %s turn only after loading the intervening page', turn => {
  const read = (items: ReturnType<typeof sessionItem>[], hasMoreBefore = false) =>
    conversationItemsOperation('card', null).responseSchema.parse({
      ...sessionPage(fixtureSession('card', 'track'), items), hasMoreBefore,
    });
  const call = { ...sessionItem('card', 2, '', 'tool_call', 'earlier'), payload: { callId: 'x', name: 'read' } };
  const result = { ...sessionItem('card', 90, '', 'tool_result', turn), payload: { callId: 'x', isError: true } };
  const sparse = applyLatestPage(applyLatestPage(undefined, read([call])), read([result], true));
  const state = (data: History) => buildConversationTranscript(historyRows(data), null);
  expect(state(sparse)).toMatchObject([{ state: 'running' }]);
  const retry = { ...call, id: 70, turnId: 'retry' };
  const ambiguous = applyLatestPage(applyLatestPage(undefined, read([call])), read([retry, result], true));
  expect(state(ambiguous)).toMatchObject([{ state: 'running' }, { state: 'running' }]);
  const before = earlierReadingPosition(sparse)!;
  const contiguous = { latest: sparse.latest, retained: [observePage(read([call]), before)] };
  expect(state(contiguous)).toMatchObject([{ state: 'failed' }]);
  const beyondGap = applyLatestPage(contiguous, read([sessionItem('card', 250, 'More')], true));
  expect(state(beyondGap)[0]).toMatchObject({ state: 'failed' });
});

it('keeps supersession when a stale terminal run patches the same turn', () => {
  const stale = { id: 'old', sessionId: 'card', turnIndex: 1, epoch: 1, hasForkAnchor: true, supersededByEpoch: null,
    triggerKind: 'user', status: 'completed', startedAtMs: 1, completedAtMs: 2 };
  const retired = { ...stale, hasForkAnchor: false, supersededByEpoch: 2 };
  const history = applyLatestPage(undefined, { ...page(rows(1)), epoch: 2, turns: [retired] });
  expect(mergeObservedTurns([retired], [stale])[0].supersededByEpoch).toBe(2);
  expect(patchHistoryTurns(history, [stale])?.latest.turns?.[0].supersededByEpoch).toBe(2);
});
