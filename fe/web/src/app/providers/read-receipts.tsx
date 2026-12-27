import type { NotifiableSessionWatermark } from '../../../../core/api/perga-v1.ts';
import { focusManager, onlineManager, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { ApiOperation, ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import {
  isUnread, isTrackUnread, markReadOperation, markUnreadOperation, readReceiptsOperation, receiptKey, toReadState, withMarkedRead,
  withMarkedUnread, withReceipt, type ReadReceipt, type ReadReceiptKind, type ReadState,
} from '../../../../core/domain/read-receipts.ts';
import type { Track } from '../../../../core/domain/track.ts';
import { useState } from '../../ui/state/public.ts';
import { useConnectionStatus } from './connection-status.tsx';
import { queryKeys } from './query-keys.ts';
import { runOperation } from './query-operation.ts';
import { useOnlineMutation } from './online-mutation.ts';

/** The provider's writes: how many are in flight, and each target's last write. */
type WriteLedger = { pending: number; tails: Map<string, Promise<void>> };
type Target = Readonly<{ kind: ReadReceiptKind; id: string }>;
type Owed = Target & Readonly<{ at: number }>;
type WriteIntent = Target & Readonly<{ operation: ApiOperation<ReadReceipt>; optimistic: (state: ReadState) => ReadState }>;
type ReceiptChannel = Pick<ReadReceipts, 'markRead' | 'markUnread'> & Readonly<{
  transport: ApiTransportPort; unauthorized: UnauthorizedChannel }>;

const ReadReceiptsContext = createContext<ReceiptChannel | null>(null);

async function write(
  client: QueryClient, ledger: WriteLedger, transport: ApiTransportPort, unauthorized: UnauthorizedChannel, intent: WriteIntent,
): Promise<void> {
  const queryKey = queryKeys.readReceipts();
  const cancelReads = () => client.cancelQueries({ queryKey });
  ledger.pending += 1;
  // This target's previous write reaches the kernel first.
  const key = receiptKey(intent.kind, intent.id);
  const previous = ledger.tails.get(key) ?? Promise.resolve();
  let settle!: () => void;
  const tail = new Promise<void>((resolve) => { settle = resolve; });
  ledger.tails.set(key, tail);
  try {
    // A read in flight may predate this write, the first read included: an invalidation would reuse it, so cancel.
    await cancelReads();
    client.setQueryData<ReadState>(queryKey, (state) => state === undefined ? state : intent.optimistic(state));
    await previous;
    const receipt = await runOperation(transport, intent.operation, unauthorized);
    // A later write of the same target keeps its own optimistic state until it answers.
    if (ledger.tails.get(key) === tail) {
      client.setQueryData<ReadState>(queryKey, (state) => state === undefined ? state : withReceipt(state, receipt));
    }
  } finally {
    settle();
    if (ledger.tails.get(key) === tail) ledger.tails.delete(key);
    ledger.pending -= 1;
    // A read started while this write was in flight may predate its commit. The last write to settle reads again.
    await cancelReads();
    if (ledger.pending === 0) void client.invalidateQueries({ queryKey });
  }
}

/**
 * The kernel's read receipts (#2596), owned by the root route. Every receipt write goes through the app's write
 * admission (`useOnlineMutation`), in the order made per target; no read that started before a write settled is the
 * final cached state. `markRead` owes an acknowledgement (the larger instant per target) and `flush` sends what is
 * owed, forgetting it once stored. A refused or failed send stays owed until a trigger. Triggers are external signals
 * only, each published by its owner: a new record, `onlineManager` going online, `focusManager` reporting focus, and
 * the published connection turning connected. A receipt write must never cause a trigger, so no send can feed back
 * into another. Triggers flush only what is owed, so none can clear a manual unread, and admission is never predicted
 * here. An owed acknowledgement outlives navigation, unmount and a hidden tab: it was seen.
 */
export function ReadReceiptsProvider({ transport, unauthorized, children }: Readonly<{
  transport: ApiTransportPort; unauthorized: UnauthorizedChannel; children: ReactNode;
}>) {
  const client = useQueryClient();
  const [{ ledger, owed, sending, missed }] = useState(() => ({ ledger: { pending: 0, tails: new Map<string, Promise<void>>() } satisfies WriteLedger,
    owed: new Map<string, Owed>(), sending: new Map<string, Owed>(), missed: new Set<string>() }));
  const mutation = useOnlineMutation({ mutationFn: (intent: WriteIntent) =>
    write(client, ledger, transport, unauthorized, intent) });
  const send = useRef(mutation.mutateAsync);
  send.current = mutation.mutateAsync;
  // An owed acknowledgement is its record: a send settles only the record it sent, never a later one. A trigger that
  // finds the record still in flight is remembered, and that key alone is sent once more when the send settles: a
  // replay is no trigger for other keys, so two failing targets cannot keep replaying each other.
  const flush = useMemo(() => {
    const flushKey = (key: string) => {
      const record = owed.get(key);
      if (record === undefined) return;
      if (sending.get(key) === record) { missed.add(key); return; }
      sending.set(key, record);
      const { kind, id, at } = record;
      const intent = { kind, id, operation: markReadOperation(kind, id, at), optimistic: (state: ReadState) => withMarkedRead(state, kind, id, at) };
      void send.current(intent).then(() => { if (owed.get(key) === record) owed.delete(key); }, () => undefined).finally(() => {
        if (sending.get(key) !== record) return;
        sending.delete(key);
        if (missed.delete(key)) flushKey(key);
      });
    };
    return () => { for (const key of [...owed.keys()]) flushKey(key); };
  }, [owed, sending, missed]);
  const channel = useMemo<ReceiptChannel>(() => ({
    transport, unauthorized,
    markRead(kind, id, activityAt) {
      // Every reader-visible event owes its own acknowledgement, even at an unchanged instant.
      const key = receiptKey(kind, id);
      owed.set(key, { kind, id, at: Math.max(owed.get(key)?.at ?? 0, activityAt ?? 0) });
      flush();
    },
    markUnread(kind, id) {
      owed.delete(receiptKey(kind, id)); // The reader's later intent wins over an acknowledgement still owed.
      return send.current({ kind, id, operation: markUnreadOperation(kind, id), optimistic: (state) => withMarkedUnread(state, kind, id) });
    },
  }), [transport, unauthorized, owed, flush]);
  useEffect(() => onlineManager.subscribe((online) => { if (online) flush(); }), [flush]);
  useEffect(() => focusManager.subscribe((focused) => { if (focused) flush(); }), [flush]);
  const connected = useConnectionStatus()?.connected === true;
  useEffect(() => {
    if (!connected) return;
    flush();
    if (ledger.pending === 0) void client.invalidateQueries({ queryKey: queryKeys.readReceipts() });
  }, [connected, flush, ledger, client]);
  return <ReadReceiptsContext.Provider value={channel}>{children}</ReadReceiptsContext.Provider>;
}

export function readReceiptsQueryOptions(transport: ApiTransportPort, unauthorized: UnauthorizedChannel) {
  return {
    queryKey: queryKeys.readReceipts(),
    // Writes and reconnects invalidate receipts. Focus always syncs other devices, while new Track
    // observers share fresh receipts instead of refetching on mount.
    staleTime: 30_000,
    refetchOnWindowFocus: 'always' as const,
    queryFn: async (): Promise<ReadState> => toReadState(await runOperation(transport, readReceiptsOperation(), unauthorized)),
  };
}

export type ReadReceipts = Readonly<{
  /** Until the kernel's receipts are read nothing is unread: no verdict is not "everything is unread". */
  isTrackUnread(trackId: string, notifiableSessions: readonly NotifiableSessionWatermark[]): boolean;
  markTrackRead(track: Pick<Track, 'id' | 'notifiableSessions'>): void;
  isUnread(kind: ReadReceiptKind, id: string, activityAt: number | null): boolean;
  /** Owes the reader an acknowledgement of `activityAt`, sent now and, if refused or failed, on the next trigger. */
  markRead(kind: ReadReceiptKind, id: string, activityAt: number | null): void;
  /** The reader's own write: rejects as any other write does (read it through `READ_RECEIPT_FAILURES`). */
  markUnread(kind: ReadReceiptKind, id: string): Promise<void>;
  /** The receipts have been read at least once. */
  ready: boolean;
  /** True while the initial receipts query is still pending. */
  loading: boolean;
  /** True when the initial receipts query failed with no cached state. */
  failed: boolean;
  /** Re-runs the read-receipts query after a failure. */
  retry: () => void;
}>;

function useReceiptChannel(): ReceiptChannel {
  const channel = useContext(ReadReceiptsContext);
  if (channel === null) throw new Error('useReadReceipts needs a ReadReceiptsProvider');
  return channel;
}

export function useReadReceipts(): ReadReceipts {
  const channel = useReceiptChannel();
  const { data, isPending, isError, refetch } = useQuery(readReceiptsQueryOptions(channel.transport, channel.unauthorized));
  return useMemo<ReadReceipts>(() => ({
    markRead: channel.markRead, markUnread: channel.markUnread,
    ready: data !== undefined,
    loading: isPending && data === undefined,
    failed: isError && data === undefined,
    retry: () => { void refetch(); },
    isTrackUnread: (id, sessions) => data !== undefined && isTrackUnread(data, id, sessions),
    markTrackRead: track => {
      if (!data) return;
      // A manual reminder and conversation updates can contribute to the same dot.
      if (data.receipts[receiptKey('track', track.id)]?.manualUnread) channel.markRead('track', track.id, 0);
      for (const { sessionId, lastNotifiableTurnAtMs } of track.notifiableSessions) {
        if (isUnread(data, 'conversation', sessionId, lastNotifiableTurnAtMs)) {
          channel.markRead('conversation', sessionId, lastNotifiableTurnAtMs);
        }
      }
    },
    isUnread: (kind, id, activityAt) => data !== undefined && isUnread(data, kind, id, activityAt),
  }), [data, isPending, isError, refetch, channel]);
}

/**
 * Owes an acknowledgement of what the reader sees: on mount, when `activityAt` moves, on `openedAt` (a repeated
 * selection) and when the tab becomes visible, only while visible. Not on the receipts' data (that would undo a manual unread).
 */
export function useReadReceipt(kind: ReadReceiptKind, id: string | null, activityAt: number | null, enabled = true, openedAt?: number) {
  const { markRead } = useReceiptChannel();
  useEffect(() => {
    if (id === null || !enabled) return;
    const record = () => {
      if (document.visibilityState === 'visible') markRead(kind, id, activityAt);
    };
    record();
    document.addEventListener('visibilitychange', record);
    return () => document.removeEventListener('visibilitychange', record);
  }, [markRead, kind, id, activityAt, enabled, openedAt]);
}

/** Clear manual unread once on admission of a view visit when the cached receipt actually carries it.
 * Reads cache imperatively so receipt updates and transient presentation/loading changes never loop. */
export function useViewReadReceipt(kind: ReadReceiptKind, id: string | null, enabled: boolean, visitKey?: string | number) {
  const client = useQueryClient();
  const { ready, markRead } = useReadReceipts();
  const seen = useRef<Readonly<{ kind: ReadReceiptKind; id: string; visitKey?: string | number }> | null>(null);
  useEffect(() => {
    if (id === null) { seen.current = null; return; }
    if (!enabled || !ready) return;
    const record = () => {
      if (document.visibilityState !== 'visible') return;
      if (seen.current?.kind === kind && seen.current.id === id && seen.current.visitKey === visitKey) return;
      seen.current = { kind, id, visitKey };
      const cached = client.getQueryData<ReadState>(queryKeys.readReceipts());
      if (cached?.receipts[receiptKey(kind, id)]?.manualUnread === true) markRead(kind, id, 0);
    };
    record();
    document.addEventListener('visibilitychange', record);
    return () => document.removeEventListener('visibilitychange', record);
  }, [client, kind, id, enabled, ready, visitKey, markRead]);
}
