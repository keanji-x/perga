import { describe, expect, it } from 'vitest';

import { sessionActivitySchema } from '../api/perga-v1.js';
import type { HarnessLiveReplies, HarnessPhaseTag } from './presentation-types.js';
import {
  activityReplies, awaitsSettling, conversationLiveOperation, liveReplyTurns, liveToolActivities, reconcileLiveReplies, replyMayStream,
  type LiveReplyCopy, type LiveReplyObservation, type LiveReplyTranscriptRow,
} from './conversation-live.js';

const poll = (turnId: string | null, items: Record<string, string>, atMs = 1): Extract<LiveReplyObservation, { kind: 'poll' }> => ({
  kind: 'poll', atMs, activeTurnId: null,
  reply: { turn_id: turnId, items: Object.entries(items).map(([item_id, text]) => ({ item_id, text })) } satisfies HarnessLiveReplies,
});
const phase = (tag: HarnessPhaseTag, latestReadStart: number): LiveReplyObservation =>
  ({ kind: 'phase', phase: tag, latestReadStart });
const transcript = (readStart: number, items: readonly LiveReplyTranscriptRow[] = []): LiveReplyObservation =>
  ({ kind: 'transcript', items, readStart });

function completed(itemUuid: string, method = 'item/completed'): LiveReplyTranscriptRow {
  return { completed: method === 'item/completed', itemId: itemUuid };
}

function run(...observations: readonly LiveReplyObservation[]): readonly LiveReplyCopy[] {
  return observations.reduce<readonly LiveReplyCopy[]>(reconcileLiveReplies, []);
}

const texts = (copies: readonly LiveReplyCopy[]) => copies.map((copy) => `${copy.turnId}/${copy.itemId}:${copy.text}`);

describe('reconcileLiveReplies', () => {
  it('holds each item of the polled turn and grows its text', () => {
    expect(texts(run(poll('T', { x: 'Hel' }), poll('T', { x: 'Hello', y: 'Second' }))))
      .toEqual(['T/x:Hello', 'T/y:Second']);
  });

  it('compares the original message positions even when a newer window is shorter', () => {
    const window = (offset: number, text: string): LiveReplyObservation => ({
      ...poll('T', {}), reply: { turn_id: 'T', items: [{ item_id: 'X', sequence: 1, offset, text }] },
    });
    const old = window(2, 'abcdef');
    const newer = window(5, 'defgh');
    const copies = run(old, newer);
    expect(liveReplyTurns(copies)[0].text).toBe('…\ndefgh');
    expect(reconcileLiveReplies(copies, old)).toBe(copies);
    expect(liveReplyTurns(run(old, newer, window(0, '🙂abcdefgh')))[0].text).toBe('🙂abcdefgh');
  });

  it('never joins disjoint windows or counts the truncation marker as message text', () => {
    const clipped = { ...poll('T', {}), reply: { turn_id: 'T', items: [{ item_id: 'x', offset: 40, text: 'done' }] } };
    const copies = run(poll('T', { x: 'start' }), clipped);
    expect(liveReplyTurns(copies)[0].text).toBe('…\ndone');
    const full = 'x'.repeat(40) + 'done';
    expect(liveReplyTurns(reconcileLiveReplies(copies, poll('T', { x: full })))[0].text).toBe(full);
  });

  it('never shortens a held text', () => {
    expect(texts(run(poll('T', { x: 'Hello' }), poll('T', { x: 'He' })))).toEqual(['T/x:Hello']);
  });

  it('does not retire a copy that a poll merely omits', () => {
    expect(texts(run(poll('T', { x: 'Hello' }), poll('T', {}), poll(null, {})))).toEqual(['T/x:Hello']);
  });

  it('answers the same array when an observation changes nothing', () => {
    const held = run(poll('T', { x: 'Hello' }));
    expect(reconcileLiveReplies(held, poll('T', { x: 'Hello' }))).toBe(held);
    expect(reconcileLiveReplies(held, transcript(5))).toBe(held);
    expect(reconcileLiveReplies(held, phase('turn_running', 5))).toBe(held);
  });

  it('(a) retires a copy once its item/completed row is in the transcript, and only that', () => {
    const held = run(poll('T', { x: 'Hello', y: 'More' }));
    expect(texts(reconcileLiveReplies(held, transcript(1, [completed('x', 'item/started')]))))
      .toEqual(['T/x:Hello', 'T/y:More']);
    expect(texts(reconcileLiveReplies(held, transcript(1, [completed('x')])))).toEqual(['T/y:More']);
  });

  it('(b) retires a copy at a transcript whose newest page a read started after a non-streaming phase fetched', () => {
    const settled = run(poll('T', { x: 'Hello' }), phase('turn_completed', 4));
    expect(settled.map((copy) => copy.settledAt)).toEqual([4]);
    /* Read 4 had started when the phase was seen, however late its result lands. */
    expect(texts(reconcileLiveReplies(settled, transcript(4)))).toEqual(['T/x:Hello']);
    expect(reconcileLiveReplies(settled, transcript(5))).toEqual([]);
  });

  it('(b) treats every phase but the three streaming ones as the end, wedged and idle included', () => {
    for (const tag of ['idle', 'turn_completed', 'wedged', 'resumed', 'pending_thread_start'] as const) {
      expect(reconcileLiveReplies(run(poll('T', { x: 'Hello' }), phase(tag, 0)), transcript(1))).toEqual([]);
    }
    for (const tag of ['issuing_turn', 'turn_running', 'issuing_interrupt'] as const) {
      expect(texts(reconcileLiveReplies(run(poll('T', { x: 'Hello' }), phase(tag, 0)), transcript(1))))
        .toEqual(['T/x:Hello']);
    }
  });

  it('(b) keeps the first settling read, and does not settle copies that arrive after it', () => {
    const held = run(poll('T', { x: 'Hello' }), phase('turn_completed', 2), phase('idle', 7), poll('T', { y: 'late' }));
    expect(held.map((copy) => copy.settledAt)).toEqual([2, null]);
    expect(texts(reconcileLiveReplies(held, transcript(3)))).toEqual(['T/y:late']);
    expect(awaitsSettling(held, 'idle')).toBe(true);
    expect(awaitsSettling(held, 'turn_running')).toBe(false);
  });

  it('(c) retires the old turn\'s copies when a poll names another turn, but not on a null turn', () => {
    expect(texts(run(poll('T1', { x: 'old' }), poll(null, {}), poll('T2', { y: 'new' })))).toEqual(['T2/y:new']);
    expect(texts(run(poll('T1', { x: 'old' }), poll('T2', {})))).toEqual([]);
  });

  it('rejects a poll outside the confirmed active turn without changing its copies', () => {
    const held = run(poll('T2', { y: 'current' }));
    expect(reconcileLiveReplies(held, { ...poll('T1', { x: 'late' }), activeTurnId: 'T2' })).toBe(held);
    expect(reconcileLiveReplies(run(poll('T1', { x: 'old' })), { ...poll('T1', { x: 'late' }), activeTurnId: 'T2' })).toEqual([]);
    expect(texts(reconcileLiveReplies(held, { ...poll('T2', { y: 'current and growing' }), activeTurnId: 'T2' })))
      .toEqual(['T2/y:current and growing']);
  });

  it('retires old copies on a confirmed run identity and keeps an already matching copy stable', () => {
    const held = run(poll('T1', { x: 'old' }));
    expect(reconcileLiveReplies(held, { kind: 'active-turn', turnId: 'T1' })).toBe(held);
    expect(reconcileLiveReplies(held, { kind: 'active-turn', turnId: 'T2' })).toEqual([]);
  });

});

describe('liveReplyTurns', () => {
  it('draws each copy as an agent turn, trimmed as the stored reply is, skipping blank ones', () => {
    const held = run(poll('T', { x: '  Hello\n', y: ' \n' }, 42));
    expect(liveReplyTurns(held)).toEqual([{ id: 'live-T-x', author: 'agent', text: 'Hello', atMs: 42 }]);
  });
});

describe('replyMayStream', () => {
  it('names exactly the phases in which a reply may still be streaming', () => {
    const all: readonly HarnessPhaseTag[] = [
      'pending_thread_start', 'idle', 'issuing_turn', 'compacting', 'issuing_interrupt', 'turn_running', 'turn_completed', 'resumed', 'wedged',
    ];
    expect(all.filter(replyMayStream)).toEqual(['issuing_turn', 'issuing_interrupt', 'turn_running']);
    expect(replyMayStream(null)).toBe(false);
  });
});

it('preserves a complete streamed prefix when a clipped snapshot catches up', () => {
  const text = 'Important start ' + 'x'.repeat(65536);
  const snapshot = { turnId: 'T', sequence: 2, reset: false, truncated: true, events: [],
    text: text.slice(-65536), textSegments: [{ sequence: 1, offset: text.length - 65536, length: 65536 }] };
  const stream = { turnId: 'T', textSegments: [{ sequence: 1, text, offset: 0 }] };
  expect(activityReplies('T', snapshot, stream)[0].text.startsWith('Important start')).toBe(true);
});

it('keeps a partial snapshot until it reaches the start of the next span', () => {
  const snapshot = { turnId: 'T', sequence: 3, reset: false, truncated: false, events: [],
    text: 'Do NOT', textSegments: [{ sequence: 1, length: 6, offset: 0 }] };
  const stream = { turnId: 'T', textSegments: [{ sequence: 1, offset: 7, text: 'release.' }] };
  expect(activityReplies('T', snapshot, stream)).toMatchObject([{ text: 'Do NOT' }]);
  expect(activityReplies('other', snapshot, stream)).toEqual([]);
  const newer = { ...snapshot, sequence: 4, text: 'Do NOT ', textSegments: [{ sequence: 1, length: 7, offset: 0 }] };
  expect(activityReplies('T', newer, stream)).toMatchObject([{ text: 'Do NOT release.' }]);
});

it('keeps a new streamed message after the last snapshot message without reviving older ones', () => {
  const snapshot = { turnId: 'T', sequence: 5, reset: false, truncated: true, events: [],
    text: 'second', textSegments: [{ sequence: 3, length: 6, offset: 2 }] };
  const stream = { turnId: 'T', textSegments: [
    { sequence: 1, offset: 0, text: 'first' },
    { sequence: 5, offset: 0, text: 'third' },
  ] };
  expect(activityReplies('T', snapshot, stream).map(item => item.text)).toEqual(['second', 'third']);
});

it('requires an offset for each snapshot segment', () => {
  expect(sessionActivitySchema.safeParse({ turnId: 'T', sequence: 2, reset: false, truncated: true, events: [],
    text: 'Do', textSegments: [{ sequence: 1, length: 2 }] }).success).toBe(false);
});

it('joins a clipped snapshot with a long overlapping stream', () => {
  const text = 'x'.repeat(65533) + 'Do';
  const snapshot = sessionActivitySchema.parse({ turnId: 'T', sequence: 2, reset: false, truncated: true, events: [],
    text, textSegments: [{ sequence: 1, length: text.length, offset: 2 }] });
  const tail = ' NOT release.' + '!'.repeat(128);
  const stream = { turnId: 'T', textSegments: [{ sequence: 1, offset: 65536, text: 'o' + tail }] };
  const [reply] = activityReplies('T', snapshot, stream);
  expect(reply.text.slice(-tail.length - 2)).toBe('Do' + tail);
  expect(reply.offset).toBe(2);
  const copies = run({ ...poll('T', {}), reply: { turn_id: 'T', items: [reply] } });
  expect(liveReplyTurns(copies)[0].text).toBe('…\n' + text + tail);
});

describe('conversationLiveOperation', () => {
  it('reads top-level activity through the unified items resource and rejects old live shapes', () => {
    const operation = conversationLiveOperation('card/1');
    expect(operation.path).toBe('/api/v1/sessions/card%2F1/items?afterId=0&limit=1');
    expect(operation.responseSchema.safeParse({ turn_id: 'T', items: [] }).success).toBe(false);
    const result = operation.responseSchema.parse({
      session: { id: 'card/1', trackId: 'track', provider: 'codex', contextUsage: null, createdAtMs: 0, updatedAtMs: 0 },
      items: [], state: 'running', readonlyReason: null, canReopen: false, workerPaused: false, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
      activity: { turnId: 'T', sequence: 1, reset: false, text: 'Live reply', truncated: false, events: [] },
    });
    expect(result.turn).toEqual({ thread_id: 'epoch-1', turn_id: 'T', items: [{ item_id: 'ws-T', text: 'Live reply' }] });
    const copies = run({ kind: 'native-poll', reply: result, atMs: 1 }, poll('T', { 'ws-T': 'Live reply' }, 2));
    expect(liveReplyTurns(copies)).toHaveLength(1);
  });
});

it('canonical live copies retire only against the actual thread, turn and item tuple',()=>{
  const observed:LiveReplyObservation={kind:'native-poll',reply:{contract:'conversation_v1',turn:{
    thread_id:'B',turn_id:'T',items:[{item_id:'X',text:'B partial'}],
  }},atMs:1};
  const held=reconcileLiveReplies([],observed);
  expect(reconcileLiveReplies(held,transcript(2,[{completed:true,itemId:'X',threadId:'A',turnId:'T'}]))).toBe(held);
  expect(reconcileLiveReplies(held,transcript(2,[{completed:true,itemId:'X',threadId:'B',turnId:'other'}]))).toBe(held);
  expect(reconcileLiveReplies(held,transcript(2,[{completed:true,itemId:'X',threadId:'B',turnId:'T'}]))).toEqual([]);
  const switched=reconcileLiveReplies(held,{kind:'native-poll',reply:{contract:'conversation_v1',turn:{
    thread_id:'C',turn_id:'T',items:[{item_id:'X',text:'C'}],
  }},atMs:2});
  expect(switched[0].nativeThreadId).toBe('C');expect(switched[0].text).toBe('C');
});

it('keeps an unsequenced call ID distinct from a numeric segment and skips ambiguous completions', () => {
  const events = [
    { sequence: 1, kind: 'session.tool_progress', createdAtMs: 1, payload: { segment: 1, callId: 'x', phase: 'started' } },
    { sequence: 2, kind: 'session.tool_progress', createdAtMs: 2, payload: { callId: '1', phase: 'completed', output: 'Done' } },
  ];
  const tools = liveToolActivities('active', [], 0, events);
  expect(tools).toMatchObject([{ state: 'running' }, { state: 'done' }]);
  expect(tools[0].id).not.toBe(tools[1].id);

  const pending = { kind: 'tool_call', itemId: '1', completed: false, outcome: false };
  const earlier = [{ ...pending, id: 1, turnId: 'one' }, { ...pending, id: 2, turnId: 'two' }];
  expect(liveToolActivities('active', earlier, 0, events)).toMatchObject([{ state: 'running' }]);
});
