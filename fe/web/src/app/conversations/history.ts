import { useCallback, useMemo } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient, type QueryState } from '@tanstack/react-query';
import type { ConversationCursor } from '../../../../core/domain/presentation-types.ts';
import type { TranscriptPosition } from '../providers/conversation-queries.ts';
import { numberReads } from './read-order.ts';
import { useState } from '../../ui/state/public.ts';
import type { ConversationPage, ConversationDisplayItem as Row } from '../../../../core/domain/conversation-display.ts';
import { confirmedTurnStatus } from '../../../../core/domain/conversation-meta.ts';
import type { SessionTurnDto } from '../../../../core/api/perga-v1.ts';

/** Coverage is an observation, never an inference from adjacent row ids.
 * Only the server’s explicit terminal cursor supplies the start-of-history fact. */
type LowerBound = Readonly<{ kind: 'start' } | { kind: 'from'; cursor: ConversationCursor }>;
export type ObservedWindow<Upper extends TranscriptPosition = TranscriptPosition> = Readonly<{
  rows: Row[];
  page: ConversationPage;
  turns?: readonly SessionTurnDto[];
  coverage: Readonly<{ lower: LowerBound; upper: Upper }>;
}>;

/** One raw-observation cache. Retained windows are ordered by observation precedence,
 * not a replay plan. A compacted window can contain more than one HTTP budget. */
export type History = Readonly<{ latest: ObservedWindow<{ kind: 'latest' }>; retained: readonly ObservedWindow[] }>;

/** The actual latest response is the ledger carrier, including for equal-content reads.
 * Retained reading rows may supply positive source facts, but never latest freshness. */
export function latestObservation(data: History | undefined): ConversationPage | undefined {
  return data?.latest.page;
}

type ReadOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { position: TranscriptPosition; signal?: AbortSignal }) => Promise<ConversationPage>;
  structuralSharing: (previous: unknown, next: unknown) => unknown;
};
export type TranscriptReads = Readonly<{
  track: <Options extends Omit<ReadOptions, 'structuralSharing'>>(options: Options) => Options & {
    structuralSharing: (previous: unknown, next: unknown) => unknown;
  };
  startOf: (result: History | undefined) => number;
  latest: () => number;
}>;

/** Each view knows only its own actual reads; injected/other-owner carriers remain unknown (0). */
export function useTranscriptReads(nextRead: () => number): TranscriptReads {
  const [reads] = useState(() => {
    const { queryFn, structuralSharing, startOf, latest } = numberReads<ConversationPage, History>(nextRead, latestObservation);
    return { track: <Options extends Omit<ReadOptions, 'structuralSharing'>>(options: Options) =>
      ({ ...options, queryFn: queryFn(options.queryFn), structuralSharing }), startOf, latest };
  });
  return reads;
}

/** Construct coverage only at the HTTP response boundary, before any compaction. */
export function observedWindow<Upper extends TranscriptPosition>(page: ConversationPage, upper: Upper): ObservedWindow<Upper> {
  return { rows: page.items, page, ...(page.turns === undefined ? {} : { turns: page.turns }),
    coverage: { upper, lower: page.next_cursor === null ? { kind: 'start' } : { kind: 'from', cursor: page.next_cursor } } };
}

type BeforePosition = Extract<TranscriptPosition, { kind: 'before' }>;

// An explicit before cursor connects pages even when the underlying IDs are sparse.
function coversBefore(older: ObservedWindow | undefined, cursor: ConversationCursor): boolean {
  return older !== undefined && ((older.rows.at(-1)?.cursor.position ?? 0) >= cursor.position
    || (older.coverage.upper.kind === 'before' && older.coverage.upper.cursor.position === cursor.position));
}

export function earlierReadingPosition(data: History | undefined): BeforePosition | undefined {
  if (data === undefined) return undefined;
  const windows = [data.latest, ...data.retained];
  for (const [index, window] of windows.entries()) {
    const { lower } = window.coverage;
    if (lower.kind === 'start') return undefined;
    if (!coversBefore(windows[index + 1], lower.cursor)) return { kind: 'before', cursor: lower.cursor };
  }
  return undefined;
}

function rowsOfWindows(windows: readonly ObservedWindow[]): Row[] {
  const rows = new Map<number, Row>();
  const covered: ObservedWindow['coverage'][] = [];
  let historyRange = 0;
  for (const [index, window] of windows.entries()) {
    for (const row of window.rows) {
      const position = row.cursor.position;
      if (rows.has(position) || covered.some(({ lower, upper }) =>
        (lower.kind === 'start' || position >= lower.cursor.position) && (upper.kind === 'latest' || position < upper.cursor.position))) continue;
      const tool = row.source.kind === 'tool_call' || row.source.kind === 'tool_result';
      rows.set(position, tool && historyRange > 0 ? { ...row, historyRange } : row);
    }
    const { lower } = window.coverage;
    if (lower.kind === 'from' && !coversBefore(windows[index + 1], lower.cursor)) historyRange++;
    covered.push(window.coverage);
  }
  return [...rows.values()].sort((a, b) => a.cursor.position - b.cursor.position);
}

/** Loaded reading rows also remain explicit positive raw sources for reconciliation.
 * A reading miss is never proof of persistent deletion outside observed coverage. */
export function historyRows(data: History | undefined): Row[] {
  return data === undefined ? [] : rowsOfWindows([data.latest, ...data.retained]);
}

// Completion and supersession are irreversible even when older reads arrive late.
function mergeTurn(existing: SessionTurnDto | undefined, incoming: SessionTurnDto): SessionTurnDto {
  if (existing === undefined) return incoming;
  const snapshot = confirmedTurnStatus(existing.status) !== undefined && confirmedTurnStatus(incoming.status) === undefined
    ? existing : incoming;
  const supersededByEpoch = existing.supersededByEpoch ?? incoming.supersededByEpoch;
  return snapshot.supersededByEpoch === supersededByEpoch ? snapshot : { ...snapshot, supersededByEpoch };
}

export function mergeObservedTurns(
  ...sources: readonly (readonly SessionTurnDto[] | null | undefined)[]
): readonly SessionTurnDto[] {
  const byId = new Map<string, SessionTurnDto>();
  for (const list of sources) {
    if (list == null) continue;
    for (const turn of list) {
      byId.set(turn.id, mergeTurn(byId.get(turn.id), turn));
    }
  }
  return [...byId.values()];
}

function mergePageTurns(windows: readonly ObservedWindow[]): readonly SessionTurnDto[] {
  const ordered: (readonly SessionTurnDto[] | undefined)[] = [];
  for (let index = windows.length - 1; index >= 0; index -= 1) {
    const window = windows[index];
    ordered.push(window?.turns ?? window?.page.turns);
  }
  return mergeObservedTurns(...ordered);
}

/** Reconcile confirmed terminal turns into cached history windows while preserving `latest.page` identity for read numbering. */
export function patchHistoryTurns(
  previous: History | undefined,
  terminalTurns: readonly SessionTurnDto[],
): History | undefined {
  if (previous === undefined || terminalTurns.length === 0) return previous;
  const terminalById = new Map<string, SessionTurnDto>();
  for (const turn of terminalTurns) {
    if (confirmedTurnStatus(turn.status) !== undefined) terminalById.set(turn.id, mergeTurn(terminalById.get(turn.id), turn));
  }
  if (terminalById.size === 0) return previous;
  const patchWindow = <Upper extends TranscriptPosition>(window: ObservedWindow<Upper>): ObservedWindow<Upper> => {
    const existing = window.turns ?? window.page.turns;
    if (existing === undefined || existing.length === 0) return window;
    let changed = false;
    const nextTurns = existing.map(turn => {
      const incoming = terminalById.get(turn.id);
      if (incoming === undefined) return turn;
      const updated = mergeTurn(turn, incoming);
      if (turn.status === updated.status && turn.completedAtMs === updated.completedAtMs
          && turn.startedAtMs === updated.startedAtMs && turn.errorText === updated.errorText
          && turn.userItemId === updated.userItemId && turn.hasForkAnchor === updated.hasForkAnchor && turn.supersededByEpoch === updated.supersededByEpoch) {
        return turn;
      }
      changed = true;
      return updated;
    });
    return changed ? { ...window, turns: nextTurns } : window;
  };
  const nextLatest = patchWindow(previous.latest);
  let retainedChanged = false;
  const nextRetained = previous.retained.map(window => {
    const patched = patchWindow(window);
    if (patched !== window) retainedChanged = true;
    return patched;
  });
  return nextLatest === previous.latest && !retainedChanged
    ? previous
    : { latest: nextLatest, retained: nextRetained };
}

function compactWindows(windows: readonly ObservedWindow[]): ObservedWindow[] {
  const compacted: ObservedWindow[] = [];
  for (const window of windows) {
    const previous = compacted.at(-1);
    const lower = previous?.coverage.lower;
    if (previous !== undefined && lower?.kind === 'from' && window.coverage.lower.kind === 'from'
      && coversBefore(window, lower.cursor)) {
      const mergedTurns = mergePageTurns([previous, window]);
      compacted[compacted.length - 1] = { rows: rowsOfWindows([previous, window]),
        page: previous.page,
        ...(mergedTurns.length === 0 ? {} : { turns: mergedTurns }),
        coverage: { upper: previous.coverage.upper, lower: window.coverage.lower } };
    } else compacted.push(window);
  }
  return compacted;
}

function sameContext(a: ConversationPage, b: ConversationPage) {
  return a.source === b.source && a.epoch === b.epoch && a.provider === b.provider;
}

export function latestHistory(previous: History | undefined, page: ConversationPage): History {
  const latest = observedWindow(page, { kind: 'latest' });
  const lower = latest.coverage.lower;
  const retained = previous === undefined || lower.kind === 'start' || !sameContext(previous.latest.page, page) ? []
    : compactWindows([previous.latest, ...previous.retained].filter(old => old.rows[0] !== undefined && old.rows[0].cursor.position < lower.cursor.position));
  return { latest, retained };
}

function earlierHistory(previous: History, cursor: ConversationCursor, page: ConversationPage): History {
  const windows = [previous.latest, ...previous.retained];
  const index = windows.findIndex(window => window.coverage.lower.kind === 'from' && window.coverage.lower.cursor.position === cursor.position);
  if (index < 0) return previous;
  const window = observedWindow(page, { kind: 'before', cursor });
  const lower = window.coverage.lower;
  const retained = lower.kind === 'start' ? [] : windows.slice(index + 1)
    .filter(old => old.rows[0] !== undefined && old.rows[0].cursor.position < lower.cursor.position);
  return { latest: previous.latest, retained: [...windows.slice(1, index + 1), window, ...retained] };
}

type EarlierIntent = { position: BeforePosition; snapshot: History; read: number; reads: TranscriptReads };

/** Use the admitting owner's ledger: another observer need not have numbered this snapshot. */
function currentEarlier(intent: EarlierIntent | undefined, state: QueryState<History> | undefined): boolean {
  return intent !== undefined && state?.fetchStatus === 'idle' && state.status === 'success' && !state.isInvalidated
    && state.data === intent.snapshot && intent.reads.startOf(state.data) === intent.read
    && earlierReadingPosition(state.data)?.cursor.position === intent.position.cursor.position;
}

/** One transcript cache. Query owns automatic latest reads; explicit reader input owns older reads.
 * A newest read supersedes an in-flight older read, even when its payload is structurally equal. */
export function useTranscriptHistory(options: ReadOptions, enabled: boolean, reads: TranscriptReads) {
  const client = useQueryClient();
  const { queryKey } = options;
  const history = useQuery({ queryKey, enabled,
    // Keep row/window sharing, but give each cache publication its own snapshot identity.
    // An unmounted owner's read ledger cannot observe a new owner's equal latest read.
    // Snapshot identity only rejects obsolete responses; it never supplies a read number.
    structuralSharing: (previous, next) => ({ ...(options.structuralSharing(previous, next) as History) }),
    queryFn: async ({ signal }) => {
      const page = await options.queryFn({ position: { kind: 'latest' }, signal });
      return latestHistory(client.getQueryData<History>(queryKey), page);
    },
  });
  const mutationKey = useMemo(() => [...queryKey, 'earlier'], [queryKey]);
  const earlier = useMutation({
    mutationKey,
    gcTime: 0,
    retry: false,
    mutationFn: async (intent: EarlierIntent) => {
      const page = await options.queryFn({ position: intent.position });
      const state = client.getQueryState<History>(queryKey);
      if (!currentEarlier(intent, state)) return;
      if (!sameContext(intent.snapshot.latest.page, page)) return client.invalidateQueries({ queryKey, exact: true });
      client.setQueryData<History>(queryKey, previous => previous === undefined ? previous : earlierHistory(previous, intent.position.cursor, page));
    },
  });
  // Keep the public mutation identity, not a structurally shared copy of its snapshot.
  // Status subscribes all observers to lifecycle changes; admission reads the cache synchronously.
  const earlierStates = useMutationState({ filters: { mutationKey, exact: true }, select: mutation => ({
    mutation, status: mutation.state.status,
  }) });
  const position = earlierReadingPosition(history.data);
  const { mutateAsync } = earlier;
  const loadEarlier = useCallback(() => {
    const state = client.getQueryState<History>(queryKey);
    const next = earlierReadingPosition(state?.data);
    if (client.isMutating({ mutationKey, exact: true,
      predicate: mutation => currentEarlier(mutation.state.variables as EarlierIntent | undefined, state) }) > 0
      || state?.fetchStatus !== 'idle' || state.status !== 'success' || state.isInvalidated
      || next === undefined || state.data === undefined) return false;
    void mutateAsync({ position: next, snapshot: state.data, read: reads.startOf(state.data), reads }).catch(() => undefined);
    return true;
  }, [client, queryKey, mutationKey, mutateAsync, reads]);
  // An old cursor's lifecycle cannot keep a newer window busy or export its obsolete error.
  const state = client.getQueryState<History>(queryKey);
  // The exact owner key types these public cache variables.
  const activeEarlier = earlierStates.map(({ mutation }) => mutation.state)
    .filter(mutation => currentEarlier(mutation.variables as EarlierIntent | undefined, state));
  const earlierPending = activeEarlier.some(mutation => mutation.status === 'pending');
  const earlierError = activeEarlier.findLast(mutation => mutation.status === 'error')?.error ?? null;
  const latest = history.data?.latest;
  const retained = history.data?.retained;
  const loadedRows = useMemo(() => latest === undefined || retained === undefined ? [] : rowsOfWindows([latest, ...retained]), [latest, retained]);
  const loadedTurns = useMemo(() => latest === undefined || retained === undefined ? [] : mergePageTurns([latest, ...retained]), [latest, retained]);
  return { ...history, loadedRows, loadedTurns, isFetching: history.isFetching || earlierPending,
    earlier: { cursor: position?.cursor.position ?? null, pending: earlierPending, failed: !earlierPending && earlierError !== null },
    error: history.error ?? (earlierPending ? null : earlierError), loadEarlier };
}
