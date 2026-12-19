// A reply as far as it has streamed (#1923 S2). The server serves the text of the running turn's
// replies that are not stored yet; the client holds its own copy of each until the transcript can
// stand for it, so the shown text converges to the durable text and is never drawn twice. It can
// be briefly absent: on Codex's systemError branch the phase turns `wedged` before the partial row
// is stored, so the copy can retire a moment before that row arrives.

import type { ConversationLiveReplies, HarnessLiveReplies, HarnessLiveReply, HarnessPhaseTag } from './presentation-types.js';
import { sessionItemsPageDtoSchema, type SessionActivity } from '../api/perga-v1.js';
import type { ApiOperation } from '../api/types.js';
import type { ConversationActivity, ConversationTurn, TranscriptObservation } from './conversation.js';
import { toolActivity, toolCall, toolEntryId, toolResult } from './conversation-tool.js';
import { toolProgressKey, workerToolActivity, type WorkerTool } from './worker-session.js';

/** How often the open conversation asks for streamed text while a reply may be streaming. */
export const LIVE_REPLY_POLL_MS = 300;

/** The phases in which a reply may still be streaming; text keeps coming until an interrupt lands. */
export function replyMayStream(phase: HarnessPhaseTag | null): boolean {
  return phase === 'issuing_turn' || phase === 'turn_running' || phase === 'issuing_interrupt';
}

/** A span starts at the first event actually seen, which can be later than its message ID. */
export type StreamedText = Readonly<{
  turnId: string;
  text: string;
  textSegments?: readonly Readonly<{
    sequence: number; length: number; offset?: number; firstEvent?: number; lastEvent?: number; missingThrough?: number;
  }>[];
  parts?: readonly { sequence: number; delta: string; segment?: number }[];
  evictedThrough?: number;
}>;

/** Server spans and WS deltas use the sequence of the first event of the message.
 * Keep the snapshot prefix even after its events have left the recent-event window. */
export function activityReplies(turnId: string, activity: SessionActivity | null | undefined, stream?: StreamedText): HarnessLiveReply[] {
  const snapshot = activity?.turnId === turnId ? activity : null;
  const items: HarnessLiveReply[] = [];
  const append = (text: string, sequence?: number) => {
    const previous = items.at(-1);
    if (previous && previous.sequence === sequence) previous.text += text;
    else items.push({ item_id: sequence === undefined ? `ws-${turnId}` : `ws-${turnId}-${sequence}`, text, sequence });
  };
  if (snapshot?.textSegments != null) {
    let offset = 0;
    for (const { length, sequence } of snapshot.textSegments) {
      append(snapshot.text.slice(offset, offset + length), sequence);
      offset += length;
    }
  } else if (snapshot?.text) append(snapshot.text);
  // Add the marker only after matching message offsets, so it never counts as streamed text.
  let firstOffset = snapshot?.truncated ? snapshot.textSegments?.[0]?.offset : 0;
  const finish = () => {
    if (firstOffset !== 0 && items.length) items[0].text = `…\n${items[0].text}`;
    return items;
  };
  if (!stream || stream.turnId !== turnId) return finish();
  const through = snapshot?.sequence ?? 0;
  const appendRecent = (until: number) => {
    if ((stream.evictedThrough ?? 0) > through) return;
    for (const part of stream.parts ?? []) {
      if (part.sequence > through && part.sequence <= until) append(part.delta, part.segment);
    }
  };
  if (!stream.textSegments || (snapshot?.text && !snapshot.textSegments)) {
    if (!snapshot && stream.text) append(stream.text);
    else appendRecent(Infinity);
    return finish();
  }

  let offset = 0;
  for (const span of stream.textSegments) {
    const start = offset;
    offset += span.length;
    if (span.lastEvent !== undefined && span.lastEvent <= through) continue;
    const previous = items.at(-1);
    const same = previous?.sequence === span.sequence;
    const from = items.length === 1 ? firstOffset : 0;
    if (span.offset === 0 || (span.offset === undefined && span.firstEvent === span.sequence)) {
      if (same) {
        items.pop();
        if (!items.length) firstOffset = 0;
      }
    } else if (span.offset !== undefined && from !== undefined) {
      // Both positions are relative to the original message, even after the snapshot was clipped.
      if (!same || from + previous.text.length < span.offset) continue;
      previous.text = previous.text.slice(0, Math.max(0, span.offset - from));
      if (items.length === 1) firstOffset = Math.min(from, span.offset);
    } else {
      // Joined mid-message. Wait for a snapshot covering any missing event.
      if ((span.missingThrough ?? 0) > through) continue;
      if (snapshot && (span.firstEvent ?? 0) <= through) {
        appendRecent(span.lastEvent ?? 0);
        continue;
      }
    }
    append(stream.text.slice(start, offset), span.sequence);
  }
  return finish();
}

export function conversationLiveOperation(cardId: string): ApiOperation<ConversationLiveReplies> {
  return {
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(cardId)}/items?afterId=0&limit=1`,
    responseSchema: sessionItemsPageDtoSchema.transform((page): ConversationLiveReplies => ({
      contract: 'conversation_v1',
      turn: page.activity?.turnId == null ? null : {
        thread_id: page.session.nativeThreadId || `epoch-${page.session.epoch}`, turn_id: page.activity.turnId,
        items: activityReplies(page.activity.turnId, page.activity),
      },
    })),
  };
}

/** A transcript row, as far as retiring a copy reads it. */
export type LiveReplyTranscriptRow = import('./conversation.js').LiveReplyTranscriptRow;

/** A durable row also covers any earlier segments paged out of the current window. */
export function storedThrough(items: readonly LiveReplyTranscriptRow[], turnId: string): number {
  return items.reduce((last, item) => item.turnId === turnId ? Math.max(last, item.sequence ?? 0) : last, 0);
}

/** Fill a pending history row in place, or show a new call until its start is stored. */
export function liveToolActivities(
  turnId: string, items: readonly TranscriptObservation[], through: number,
  events: SessionActivity['events'], streamed: readonly WorkerTool[] = [],
): ConversationActivity[] {
  const stored = new Map(items.filter(item => item.turnId === turnId && item.kind === 'tool_call')
    .map(item => [item.sequence ?? item.itemId, item]));
  // Without segments only the stream has start order. Polling can see completions out of order.
  const firstStored = streamed.findIndex(tool => stored.has(toolProgressKey(tool)));
  const pagedOut = new Set(firstStored > 0 ? streamed.slice(0, firstStored).map(toolProgressKey) : []);
  const activities: ConversationActivity[] = [];
  for (const [key, tool] of workerToolActivity(events, streamed)) {
    let row = stored.get(key);
    const done = tool.phase === 'completed';
    // A start in this turn always supplies its segment on completion. An unsequenced
    // result can belong to an earlier turn, even after a retry reuses the call ID.
    if (done && tool.segment === undefined) {
      const calls = items.filter(item => item.kind === 'tool_call' && item.itemId === tool.callId
        && (item.turnId !== turnId || item.sequence === undefined));
      const sameTurn = calls.filter(item => item.turnId === turnId);
      const open = (sameTurn.length ? sameTurn : calls).filter(item => !item.completed);
      if (calls.length && open.length !== 1) continue;
      row = open[0];
      if (row?.beforeGap && row.turnId !== turnId) continue;
    }
    if (row && (row.completed || !done)) continue;
    if (!row && tool.segment !== undefined && tool.segment <= through) continue;
    if (!row && tool.segment === undefined && done && pagedOut.has(key)) continue;
    const call = row?.pendingTool ?? toolCall(tool.name ?? 'tool', tool.args);
    const result = done ? toolResult(tool.output, tool.isError) : undefined;
    activities.push({ id: row ? toolEntryId(row.id) : `live-tool-${turnId}-${tool.segment ?? 'call'}-${tool.callId}`,
      atMs: tool.atMs, activitySequence: tool.segment, ...toolActivity(call, result) });
  }
  return activities;
}

/** A new turn can replace the stream before history replaces the old tool starts.
 * Only keep completions that still update an open stored row, never append old activity. */
export function retainToolUpdates(
  items: readonly TranscriptObservation[], previous: readonly ConversationActivity[], current: readonly ConversationActivity[],
): readonly ConversationActivity[] {
  if (!previous.length) return current;
  const open = new Set(items.filter(row => row.kind === 'tool_call' && !row.completed).map(row => toolEntryId(row.id)));
  for (const activity of current) open.delete(activity.id);
  const kept = previous.filter(activity => activity.state !== 'running' && open.has(activity.id));
  return kept.length ? [...kept, ...current] : current;
}

/** The client's copy of one streamed reply, item `itemId` of turn `turnId`. */
export type LiveReplyCopy = Readonly<{
  sequence?: number;
  turnId: string;
  nativeThreadId:string|null;
  itemId: string;
  /** The longest text any poll has reported; always a prefix of the stored text. */
  text: string;
  /** When the client first saw it; nothing has stored a time for it yet. */
  atMs: number;
  /**
   * The latest transcript read start when a phase in which no reply streams was observed while this
   * copy was held, or `null` before that. A transcript whose newest page a later read fetched
   * retires the copy.
   */
  settledAt: number | null;
}>;

/**
 * One thing the client learned. Transcript reads are numbered in the order they start. A `phase`
 * observation carries the number of the latest read started when the phase was seen; a
 * `transcript` observation carries the number of the read its newest page came from, so a result
 * that only adds older pages keeps the number of the read before it.
 */
export type LiveReplyObservation =
  | Readonly<{ kind: 'poll'; reply: HarnessLiveReplies; atMs: number; activeTurnId: string | null }>
  | Readonly<{ kind:'native-poll';reply:ConversationLiveReplies;atMs:number }>
  | Readonly<{ kind: 'active-turn'; turnId: string }>
  | Readonly<{ kind: 'phase'; phase: HarnessPhaseTag; latestReadStart: number }>
  | Readonly<{ kind: 'transcript'; items: readonly LiveReplyTranscriptRow[]; readStart: number }>;

/**
 * The copies after one observation; the same array when nothing changed. A copy of item X of turn
 * T is retired at the first of: (a) X's `item/completed` row is in the transcript; (b) the
 * transcript's newest page comes from a read that started after a non-streaming phase was seen;
 * (c) a poll or confirmed run names a turn other than T. A poll outside a known active turn is ignored. A poll that omits X does not retire it, and no poll
 * shortens a held text.
 */
export function reconcileLiveReplies(
  copies: readonly LiveReplyCopy[], observation: LiveReplyObservation,
): readonly LiveReplyCopy[] {
  switch (observation.kind) {
    case 'poll': return withPoll(copies, observation.reply, observation.atMs, observation.activeTurnId, null);
    case 'native-poll': {
      const turn=observation.reply.turn;
      if(turn === null)return copies;
      const current=copies.filter(copy=>copy.nativeThreadId === turn.thread_id && copy.turnId === turn.turn_id);
      return withPoll(current.length === copies.length ? copies:current,{turn_id:turn.turn_id,items:turn.items},observation.atMs,null,turn.thread_id);
    }
    case 'active-turn': return copiesForTurn(copies, observation.turnId);
    case 'phase': {
      if (!awaitsSettling(copies, observation.phase)) return copies;
      const start = observation.latestReadStart;
      return copies.map((copy) => copy.settledAt === null ? { ...copy, settledAt: start } : copy);
    }
    case 'transcript': {
      const stored = storedItemIds(observation.items);
      const through = copies.length === 0 ? 0 : storedThrough(observation.items, copies[0].turnId);
      const kept = copies.filter((copy) => (copy.sequence === undefined || copy.sequence > through)
        && !(copy.nativeThreadId === null ? stored.has(copy.itemId)
        : observation.items.some(item=>item.completed && item.itemId === copy.itemId
          && item.threadId === copy.nativeThreadId && item.turnId === copy.turnId))
        && (copy.settledAt === null || observation.readStart <= copy.settledAt));
      return kept.length === copies.length ? copies : kept;
    }
  }
}

/** Whether observing `phase` would settle a held copy: no reply streams, and one is not yet settled. */
export function awaitsSettling(copies: readonly LiveReplyCopy[], phase: HarnessPhaseTag): boolean {
  return !replyMayStream(phase) && copies.some((copy) => copy.settledAt === null);
}

/** A run's confirmed identity and a live poll use the same retirement rule. */
function copiesForTurn(copies: readonly LiveReplyCopy[], turnId: string): readonly LiveReplyCopy[] {
  const kept = copies.filter((copy) => copy.turnId === turnId);
  return kept.length === copies.length ? copies : kept;
}

function withPoll(
  copies: readonly LiveReplyCopy[], reply: HarnessLiveReplies, atMs: number, activeTurnId: string | null, nativeThreadId:string|null,
): readonly LiveReplyCopy[] {
  const active = activeTurnId === null ? copies : copiesForTurn(copies, activeTurnId);
  if (activeTurnId !== null && reply.turn_id !== activeTurnId) return active;
  /* A `null` turn says only that nothing streams right now, not that the held turn is over. */
  const turnId = reply.turn_id;
  if (turnId === null) return active;
  const current = copiesForTurn(active, turnId);
  let changed = current !== active;
  const next = [...current];
  for (const item of reply.items) {
    const index = next.findIndex((copy) => copy.itemId === item.item_id);
    const held = next[index];
    if (held === undefined) {
      next.push({ turnId, nativeThreadId, itemId: item.item_id, text: item.text, sequence: item.sequence, atMs, settledAt: null });
      changed = true;
    } else if (item.text.length > held.text.length) {
      next[index] = { ...held, text: item.text };
      changed = true;
    }
  }
  return changed ? next : active;
}

function storedItemIds(items: readonly LiveReplyTranscriptRow[]): ReadonlySet<string> {
  return new Set(items.flatMap((item) =>
    item.completed && item.itemId !== null ? [item.itemId] : []));
}

/** The copies the transcript does not yet stand for, as the agent turns they will become. */
export function liveReplyTurns(copies: readonly LiveReplyCopy[]): readonly ConversationTurn[] {
  return copies.flatMap((copy) => {
    /* Trimmed as the stored reply is, so the text does not move when the row replaces it. */
    const text = copy.text.trim();
    return text === '' ? [] : [{ id: copy.nativeThreadId === null ? `live-${copy.turnId}-${copy.itemId}` : `live-native:${encodeURIComponent(JSON.stringify([copy.nativeThreadId,copy.turnId,copy.itemId]))}`, author: 'agent' as const, text, atMs: copy.atMs,
      ...(copy.sequence === undefined ? {} : { activitySequence: copy.sequence }),
      ...(copy.nativeThreadId === null ? {} : { nativeTurn: { threadId: copy.nativeThreadId, turnId: copy.turnId } }),
    }];
  });
}
