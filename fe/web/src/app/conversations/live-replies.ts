import { hashKey, notifyManager, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import { activityContent } from '../../../../core/domain/conversation-activity-content.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { HarnessLiveReplies, HarnessPhaseTag } from '../../../../core/domain/presentation-types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import type { ConversationActivity, TranscriptEntry, TranscriptObservation } from '../../../../core/domain/conversation.ts';
import {
  LIVE_REPLY_POLL_MS, activityReplies, liveToolActivities, retainToolUpdates, storedThrough, liveReplyTurns, reconcileLiveReplies, replyMayStream,
  type LiveReplyCopy, type LiveReplyObservation,
} from '../../../../core/domain/conversation-live.ts';
import { cancelThenInvalidate } from '../events/query-refresh.ts';
import type { SessionLiveBuffer } from '../events/query-invalidation-adapter.ts';
import { useConnectionStatus } from '../providers/connection-status.tsx';
import { harnessLiveQueryOptions } from '../providers/conversation-queries.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { type History, type TranscriptReads } from './history.ts';
import { useState } from '../../ui/state/public.ts';

const NO_COPIES: readonly LiveReplyCopy[] = Object.freeze([]);

type HeldCopies = Readonly<{ cardId: string; read: number; copies: readonly LiveReplyCopy[]; lastReply: HarnessLiveReplies | import('../../../../core/domain/presentation-types.ts').ConversationLiveReplies | null }>;

/**
 * The open conversation's streamed replies (#1923 S2), as agent turns for the transcript's tail.
 * Polls `GET …/harness/live` only while this card is mounted and a reply may stream; the query
 * layer's recovery gating applies as it does to every read. Copies belong to one card and epoch.
 */
export function useLiveReplies({ transport, unauthorized, cardId, epoch, enabled, phase, runningTurnId, nextRead, transcriptKey, transcriptReads, items, activity }: {
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  cardId: string;
  epoch: number;
  enabled: boolean;
  phase: HarnessPhaseTag | null;
  /** Confirmed run identity, or null while no running turn is known. */
  runningTurnId: string | null;
  /** Tab-owned read order; each streaming visit receives a unique boundary. */
  nextRead: () => number;
  /** The key of the transcript query the rows come from: its results are read and re-read here. */
  transcriptKey: readonly unknown[];
  /** The numbering that query's reads were tracked with. */
  transcriptReads: TranscriptReads;
  /** Every loaded transcript row. */
  items: readonly TranscriptObservation[];
  activity?: import('../../../../core/api/perga-v1.ts').SessionActivity | null;
}): readonly TranscriptEntry[] {
  const client = useQueryClient();
  const wsConnected = useConnectionStatus()?.connected === true;
  const streaming = enabled && replyMayStream(phase);
  const scope = useStreamReadScope(cardId, epoch, streaming, phase, runningTurnId, nextRead);
  const liveOptions = harnessLiveQueryOptions(transport, cardId, unauthorized);
  const live = useQuery({
    ...liveOptions,
    // A delayed initial read cannot hold up or answer a later streaming visit.
    // Prefix invalidation still reaches the card; cached payload shape is unchanged.
    queryKey: queryKeys.conversationLiveRead(cardId, scope.read, scope.turnId),
    enabled: streaming && !wsConnected,
    refetchInterval: LIVE_REPLY_POLL_MS,
    gcTime: 0,
  });
  const [held, setHeld] = useState<HeldCopies>(() => ({ cardId, read: scope.read, copies: NO_COPIES, lastReply: null }));
  const copies = held.cardId === cardId && held.read === scope.read ? held.copies : NO_COPIES;
  /* Leaving a card forgets its copies, so returning to it never brings back text from before. */
  useEffect(() => {
    setHeld((current) => current.cardId === cardId && current.read === scope.read
      ? current : { cardId, read: scope.read, copies: NO_COPIES, lastReply: null });
  }, [cardId, scope.read]);
  const apply = useCallback((observation: LiveReplyObservation) => {
    setHeld((current) => {
      const base = current.cardId === cardId && current.read === scope.read ? current.copies : NO_COPIES;
      const next = reconcileLiveReplies(base, observation);
      return next === base && current.cardId === cardId && current.read === scope.read
        ? current : { cardId, read: scope.read, copies: next,
          lastReply: current.cardId === cardId && current.read === scope.read ? current.lastReply : null };
    });
  }, [cardId, scope.read]);
  /* Which read the stored transcript's latest observation came from. Numbered rather than timed: a read
     started in the same millisecond as a phase observation would otherwise be ambiguous. */
  const readTranscriptStart = useCallback(
    () => transcriptReads.startOf(client.getQueryData<History>(transcriptKey)),
    [client, transcriptKey, transcriptReads],
  );
  const transcriptHash = useMemo(() => hashKey(transcriptKey), [transcriptKey]);
  const subscribeToQueries = useCallback((notify: () => void) => {
    // Query creation/removal can notify while another view is rendering. Match
    // React Query's own subscription schedule; snapshots still read the same cache.
    const scheduled = notifyManager.batchCalls(notify);
    return client.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === transcriptHash) scheduled();
    });
  }, [client, transcriptHash]);
  const transcriptStart = useSyncExternalStore(subscribeToQueries, readTranscriptStart);

  const reply = live.data;
  // Consume each cache value before committing children, instead of committing
  // the old body once and then the grown body in a passive effect. The cursor
  // survives transcript retirement so a completed item is not re-added forever.
  if (reply !== undefined && scope.streaming && (held.cardId !== cardId || held.read !== scope.read || held.lastReply !== reply)) {
    setHeld({ cardId, read: scope.read, lastReply: reply,
      copies: reconcileLiveReplies(copies, 'contract' in reply ? {kind:'native-poll',reply,atMs:Date.now()}
        : { kind: 'poll', reply, atMs: Date.now(), activeTurnId: scope.turnId }) });
  }

  const sessionLiveKey = useMemo(() => queryKeys.sessionLive(cardId), [cardId]);
  const sessionLiveHash = useMemo(() => hashKey(sessionLiveKey), [sessionLiveKey]);
  const subscribeToSessionLive = useCallback((notify: () => void) => {
    const scheduled = notifyManager.batchCalls(notify);
    return client.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === sessionLiveHash) scheduled();
    });
  }, [client, sessionLiveHash]);
  const buffer = useSyncExternalStore(
    subscribeToSessionLive,
    () => client.getQueryData<SessionLiveBuffer>(sessionLiveKey),
  );

  // Deltas carry no epoch. After a reset, wait for a confirmed turn before trusting the buffer.
  const turnId = scope.turnId ?? (epoch === 1 ? buffer?.turnId : undefined);
  // The run can finish before history catches up. Only a later latest-page read can
  // discard unmatched previews. A stored tool start says nothing about its result.
  const [settlement, setSettlement] = useState<{ read: number; turnId?: string; at: number } | null>(null);
  const settledAt = settlement?.read === scope.read && settlement.turnId === turnId ? settlement.at : null;
  const retired = settledAt !== null && transcriptStart > settledAt;
  // Preserve the snapshot prefix when the run settles before its newest history page arrives.
  const [last, setLast] = useState({ cardId, epoch, turnId, activity });
  const snapshot = retired ? null : activity ?? (!streaming && last.cardId === cardId && last.epoch === epoch && last.turnId === turnId ? last.activity : null);
  if (last.cardId !== cardId || last.epoch !== epoch || last.turnId !== turnId || last.activity !== snapshot)
    setLast({ cardId, epoch, turnId, activity: snapshot });

  const wsLive = !retired && buffer?.turnId === turnId ? buffer : undefined;
  const latestSegment = useMemo(() => wsLive === undefined ? 0 : wsLive.tools.reduce(
    (latest, tool) => Math.max(latest, tool.segment ?? 0),
    Math.max(wsLive.textSegments.at(-1)?.sequence ?? 0, wsLive.thoughts?.at(-1)?.segment ?? 0)), [wsLive]);

  const visible = useMemo(
    () => {
      let current = copies;
      if (turnId != null && !retired) {
        const recent = snapshot?.events.findLast(event => event.kind === 'session.text_delta');
        const replies = activityReplies(turnId, snapshot, wsLive);
        const storedText = items.some(item => item.turnId === turnId && item.completed && item.kind === 'assistant_text' && item.sequence === undefined);
        current = reconcileLiveReplies(current, {
          kind: 'poll',
          reply: { turn_id: turnId, items: replies.filter(reply => reply.sequence !== undefined || !storedText) },
          atMs: Math.max(wsLive?.updatedAtMs ?? 0, recent?.createdAtMs ?? 0),
          activeTurnId: null,
        });
      }
      return reconcileLiveReplies(current, { kind: 'transcript', items, readStart: transcriptStart });
    },
    [copies, items, transcriptStart, turnId, wsLive, retired, snapshot],
  );

  const through = useMemo(() => turnId == null ? 0 : storedThrough(items, turnId), [items, turnId]);
  const thoughts = useMemo((): readonly ConversationActivity[] => {
    if (turnId == null || retired) return [];
    const stream = wsLive;
    const activities: ConversationActivity[] = [];
    for (const thought of stream?.thoughts ?? []) {
      const segment = thought.segment;
      if (thought.text.trim() === '' || segment <= through) continue;
      const doneThinking = stream?.completed === true || latestSegment > segment;
      activities.push({
        id: `live-thinking-${turnId}-${segment}`,
        activitySequence: segment,
        author: 'activity',
        verb: doneThinking ? 'Thought' : 'Thinking',
        target: null,
        state: doneThinking ? 'done' : 'running',
        durationMs: null,
        detail: null,
        ...activityContent(thought.text),
        tool: null,
        atMs: stream?.updatedAtMs ?? 0,
      });
    }
    return activities;
  }, [turnId, through, wsLive, latestSegment, retired]);

  const updates = useMemo((): readonly ConversationActivity[] => turnId == null || retired ? []
    : liveToolActivities(turnId, items, through, snapshot?.events ?? [], wsLive?.tools),
    [turnId, retired, items, through, snapshot?.events, wsLive?.tools]);
  // An automatic queue handoff can replace the stream before an older history read finishes.
  const [tools, setTools] = useState({ cardId, epoch, turnId, after: transcriptStart, source: updates, shown: updates });
  const sameEpoch = tools.cardId === cardId && tools.epoch === epoch;
  if (!sameEpoch || tools.turnId !== turnId || tools.source !== updates || transcriptStart > tools.after) {
    const after = sameEpoch && tools.turnId === turnId ? tools.after : transcriptReads.latest();
    const shown = sameEpoch && !retired && transcriptStart <= after
      ? retainToolUpdates(items, tools.shown, updates) : updates;
    setTools({ cardId, epoch, turnId, after: Math.max(transcriptStart, after), source: updates, shown });
  }

  const hasPreview = visible.length > 0 || thoughts.length > 0 || updates.length > 0;
  useEffect(() => {
    if (buffer && buffer.turnId === turnId && (retired || (buffer.completed && !hasPreview))
      && client.getQueryData(sessionLiveKey) === buffer)
      client.removeQueries({ queryKey: sessionLiveKey, exact: true });
  }, [client, sessionLiveKey, buffer, hasPreview, turnId, retired]);

  /* Only a read started after this point stands for the phase, however late an earlier one lands.
     The transcript is re-read here so that one always starts; the cancel comes first because the
     query layer would hand back an initial read still in flight in place of a new one. */
  const rereadAfter = useRef<number | null>(null);
  const reread = useCallback(() => {
    rereadAfter.current = transcriptReads.latest();
    void cancelThenInvalidate(client, transcriptKey);
  }, [client, transcriptKey, transcriptReads]);
  useEffect(() => {
    if (phase === null || replyMayStream(phase) || !hasPreview || settledAt !== null) return;
    if (scope.turnId === null && wsLive && !wsLive.completed) return;
    const at = transcriptReads.latest();
    setSettlement({ read: scope.read, turnId, at });
    apply({ kind: 'phase', phase, latestReadStart: at });
    reread();
  }, [apply, phase, reread, transcriptReads, hasPreview, scope.read, scope.turnId, turnId, settledAt, wsLive]);
  /* Another reader can supersede the re-read and keep the stored latest observation,
     so while a settled copy still shows, an idle transcript is read again until a later read lands.
     Not after a failed read: the query layer's retries are spent by then, and starting another here
     would retry it for as long as the conversation stays open. The next event or refetch resumes. */
  const transcriptLanded = useSyncExternalStore(subscribeToQueries, () => {
    const state = client.getQueryState(transcriptKey);
    return state?.fetchStatus === 'idle' && state.status === 'success';
  });
  const awaitsRead = hasPreview && settledAt !== null && !retired;
  useEffect(() => {
    const after = rereadAfter.current;
    if (!transcriptLanded || !awaitsRead || after === null || transcriptReads.latest() <= after) return;
    reread();
  }, [awaitsRead, reread, transcriptLanded, transcriptReads]);
  useEffect(() => {
    if (visible !== copies) apply({ kind: 'transcript', items, readStart: transcriptStart });
  }, [apply, copies, items, transcriptStart, visible]);

  return useMemo(() => [...thoughts, ...tools.shown, ...liveReplyTurns(visible)]
    .sort((a, b) => (a.activitySequence ?? 0) - (b.activitySequence ?? 0)), [thoughts, tools.shown, visible]);
}


/** A view's streaming read window, not another server execution state. Keep the
 * last confirmed identity through an interrupt; losing an optional run clock
 * must not drop its reply. Entering issuing_turn is a new start even when no
 * non-streaming phase was observed. Query keys bind separately to confirmed ids. */
function useStreamReadScope(
  cardId: string, epoch: number, streaming: boolean, phase: HarnessPhaseTag | null,
  runningTurnId: string | null, nextRead: () => number,
) {
  const [scope, setScope] = useState(() => ({ cardId, epoch, streaming, phase, turnId: runningTurnId, read: nextRead() }));
  const starts = scope.cardId !== cardId || scope.epoch !== epoch || (streaming && !scope.streaming)
    || (streaming && phase === 'issuing_turn' && scope.phase !== 'issuing_turn');
  const turnId = starts ? runningTurnId : runningTurnId ?? scope.turnId;
  if (starts || scope.streaming !== streaming || scope.phase !== phase || scope.turnId !== turnId) {
    const next = { cardId, epoch, streaming, phase, turnId, read: starts ? nextRead() : scope.read };
    setScope(next);
    return next;
  }
  return scope;
}
