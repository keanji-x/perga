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

export type StreamedText = Readonly<{
  turnId: string;
  textSegments: readonly Readonly<{ sequence: number; offset: number; text: string }>[];
}>;

/** Compare positions in the original message, before adding any truncation marker. */
function endOf(reply: Pick<HarnessLiveReply, 'text' | 'offset'>): number {
  return (reply.offset ?? 0) + reply.text.length;
}

/** A sequence identifies the message. Offsets identify the parts of that message we actually have. */
export function activityReplies(turnId: string, activity: SessionActivity | null | undefined, stream?: StreamedText): HarnessLiveReply[] {
  const snapshot = activity?.turnId === turnId ? activity : null;
  if (snapshot?.text && !snapshot.textSegments) return [{ item_id: `ws-${turnId}`, text: snapshot.text }];

  const items = new Map<number, HarnessLiveReply & { offset: number }>();
  const add = (sequence: number, offset: number, text: string) => {
    items.set(sequence, { item_id: `ws-${turnId}-${sequence}`, sequence, offset, text });
  };
  if (snapshot?.textSegments) {
    let cursor = 0;
    for (const { sequence, offset, length } of snapshot.textSegments) {
      add(sequence, offset, snapshot.text.slice(cursor, cursor + length));
      cursor += length;
    }
  }
  if (stream?.turnId === turnId) {
    // Task events can advance the snapshot counter between reserving a segment and publishing its text.
    const lastMessage = snapshot?.textSegments?.at(-1)?.sequence ?? 0;
    for (const { sequence, offset, text } of stream.textSegments) {
      const item = items.get(sequence);
      if (!item) {
        // Don't revive messages outside the retained snapshot or display a suffix across a gap.
        if (sequence > lastMessage && offset === 0) add(sequence, offset, text);
        continue;
      }
      const end = endOf(item);
      if (offset > end || offset + text.length < item.offset) continue;
      // Even a fully caught-up snapshot may have clipped a prefix we already received.
      if (offset < item.offset) {
        item.text = text.slice(0, item.offset - offset) + item.text;
        item.offset = offset;
      }
      if (offset + text.length > end) item.text += text.slice(end - offset);
    }
  }
  return [...items.values()];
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
  /** The retained window in the original message, in UTF-16 code units. */
  offset?: number;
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
 * moves the end of a held reply backwards.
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
      next.push({ turnId, nativeThreadId, itemId: item.item_id, text: item.text, offset: item.offset, sequence: item.sequence, atMs, settledAt: null });
    } else {
      // Prefer the furthest end, then the most complete prefix at that position.
      const advance = endOf(item) - endOf(held);
      if (advance < 0 || (advance === 0 && item.text.length <= held.text.length)) continue;
      next[index] = { ...held, text: item.text, offset: item.offset };
    }
    changed = true;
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
    const text = (copy.offset ? `…\n${copy.text}` : copy.text).trim();
    return text === '' ? [] : [{ id: copy.nativeThreadId === null ? `live-${copy.turnId}-${copy.itemId}` : `live-native:${encodeURIComponent(JSON.stringify([copy.nativeThreadId,copy.turnId,copy.itemId]))}`, author: 'agent' as const, text, atMs: copy.atMs,
      ...(copy.sequence === undefined ? {} : { activitySequence: copy.sequence }),
      ...(copy.nativeThreadId === null ? {} : { nativeTurn: { threadId: copy.nativeThreadId, turnId: copy.turnId } }),
    }];
  });
}
