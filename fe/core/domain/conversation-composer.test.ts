import { expect, it } from 'vitest';

import { MAX_ATTACHMENTS_PER_MESSAGE } from '../api/perga-v1.js';
import { SYSTEM_PRESENTATION_LABELS, type TranscriptEntry } from './conversation.js';
import {
  composerContentFromSentMessage, editedTurnMessageIds, editedTurnRefill, isComposerEmpty,
  isLatestTurn, isSameComposer, withoutEditedTurn, withRefill,
} from './conversation-composer.js';
import { serializeMessageWithRefs, type PergaRef } from './perga-ref.js';

const image = (id: string) => ({ id, contentType: 'image/png', size: 4, url: `/api/v1/tracks/t/media/${id}` });

/** Typed entry fixtures exercise composer policy independently of transport parsing. */
type Segment = Readonly<{ presentation: string; text: string; attachments?: readonly import('./presentation-types.js').PlannerAttachment[] }>;
const said = (id: number, _turnId: string, segments: readonly Segment[]): TranscriptEntry[] => segments.map((segment, index) =>
  segment.presentation === 'user'
    ? { id: `${id}:${index}`, author: 'you', text: segment.text.replace(/^User says:\n/, '').trim(), attachments: segment.attachments ?? [], atMs: id }
    : { id: `${id}:${index}`, author: 'system', label: SYSTEM_PRESENTATION_LABELS[segment.presentation as keyof typeof SYSTEM_PRESENTATION_LABELS], text: segment.text, atMs: id });
const answer = (id: number, _turnId: string, text: string): TranscriptEntry[] => [{ id: String(id), author: 'agent', text, atMs: id }];
const ended = (id: number, turnId: string): TranscriptEntry[] => [{ id: `outcome-${id}`, author: 'turn', turnId, status: 'completed', elapsedMs: null, atMs: id }];
const entriesOf = (groups: readonly TranscriptEntry[][]) => groups.flat();

it('refills from the transcript what the turn said: prompt and steers, lead dropped, each image once', () => {
  const prompt = { presentation: 'user' as const, text: 'User says:\n  Original prompt\n', attachments: [image('a.png')] };
  const steer = { presentation: 'user' as const, text: 'User says:\nA steer', attachments: [image('a.png'), image('b.png')] };
  const picture = { presentation: 'user' as const, text: 'User says:\n', attachments: [image('c.png')] };
  const entries = entriesOf([
    said(1, 'turn-0', [{ presentation: 'user', text: 'User says:\nEarlier', attachments: [image('z.png')] }]),
    answer(2, 'turn-0', 'Earlier answer'), ended(3, 'turn-0'),
    said(11, 'turn-1', [prompt]), said(12, 'turn-1', [steer]), said(13, 'turn-1', [picture]),
    answer(14, 'turn-1', 'Answer'), ended(15, 'turn-1'),
  ]);
  expect(editedTurnRefill(entries, 'outcome-15')).toEqual({
    text: 'Original prompt\n\nA steer', attachments: [image('a.png'), image('b.png'), image('c.png')],
  });
  expect(withoutEditedTurn(entries, 'outcome-15')).toEqual(entries.slice(0, 3));
});

const you = (id: string, text: string): TranscriptEntry => ({ id, author: 'you', text, atMs: 1 });
const agent = (id: string, text: string, origin?: 'ask'): TranscriptEntry =>
  ({ id, author: 'agent', text, atMs: 1, ...(origin === undefined ? {} : { origin }) });
const outcome = (id: string, turnId: string): TranscriptEntry =>
  ({ id, author: 'turn', turnId, status: 'completed', elapsedMs: null, atMs: 1 });

it('hides the turn from its first message of yours, never what came between the turns', () => {
  const entries = [
    you('u0', 'Earlier'), agent('a0', 'Earlier answer'), outcome('o0', 'turn-0'),
    agent('n', 'A question between turns', 'ask'),
    you('u1', 'Prompt'), agent('a1', 'Answer'), outcome('o1', 'turn-1'),
  ];
  expect(withoutEditedTurn(entries, 'o1').map((entry) => entry.id)).toEqual(['u0', 'a0', 'o0', 'n']);
  expect(editedTurnRefill(entries, 'o1')).toEqual({ text: 'Prompt', attachments: [] });
  /* The first turn has no outcome before it. */
  expect(withoutEditedTurn(entries, 'o0').map((entry) => entry.id)).toEqual(['n', 'u1', 'a1', 'o1']);
});

it('marks only that turn’s messages of yours, and knows it for the latest only while nothing follows its outcome', () => {
  const entries = [
    you('u0', 'Earlier'), outcome('o0', 'turn-0'),
    you('u1', 'Prompt'), you('u2', 'Steer'), agent('a1', 'Answer'), outcome('o1', 'turn-1'),
  ];
  expect([...editedTurnMessageIds(entries, 'o1')]).toEqual(['u1', 'u2']);
  expect([...editedTurnMessageIds(entries, 'gone')]).toEqual([]);
  expect(isLatestTurn(entries, 'o1')).toBe(true);
  expect(isLatestTurn(entries, 'o0')).toBe(false);
  expect(isLatestTurn([...entries, you('u3', 'From elsewhere')], 'o1')).toBe(false);
  expect(isLatestTurn(entries.slice(0, 2), 'o1')).toBe(false);
});

it('finds nothing to edit or hide for an outcome the transcript no longer shows, or a turn with no message of yours', () => {
  const entries = [you('u0', 'Earlier'), outcome('o0', 'turn-0'), agent('a1', 'Automatic'), outcome('o1', 'turn-1')];
  expect(editedTurnRefill(entries, 'gone')).toBeNull();
  expect(withoutEditedTurn(entries, 'gone')).toBe(entries);
  expect(editedTurnRefill(entries, 'o1')).toBeNull();
  expect(withoutEditedTurn(entries, 'o1')).toBe(entries);
});

it('tells an untouched refill from a changed one by its words and image ids in order', () => {
  const refill = { text: 'Prompt', attachments: [image('a.png'), image('b.png')] };
  expect(isSameComposer({ text: 'Prompt', attachments: [image('a.png'), image('b.png')] }, refill)).toBe(true);
  expect(isSameComposer({ text: 'Prompt ', attachments: refill.attachments }, refill)).toBe(false);
  expect(isSameComposer({ text: 'Prompt', attachments: [image('a.png')] }, refill)).toBe(false);
  expect(isSameComposer({ text: 'Prompt', attachments: [image('b.png'), image('a.png')] }, refill)).toBe(false);
});

it('adds a refill to a composer that already holds something, discarding nothing', () => {
  const refill = { text: 'Removed prompt', attachments: [image('a.png'), image('b.png')] };
  expect(withRefill({ text: '  ', attachments: [] }, refill)).toEqual(refill);
  expect(withRefill({ text: 'Typed', attachments: [image('a.png')] }, refill)).toEqual({
    text: 'Typed\n\nRemoved prompt', attachments: [image('a.png'), image('b.png')],
  });
  expect(withRefill({ text: 'Typed', attachments: [] }, { text: '', attachments: [image('c.png')] }))
    .toEqual({ text: 'Typed', attachments: [image('c.png')] });
});

/* #2068 item 19: the composer's one image cap holds for a refill as for a pick, so a refill never makes a send the
   server must refuse. */
it('never takes more images than a message carries, keeping the composer’s own first', () => {
  const images = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => image(`${index}.png`));
  expect(withRefill({ text: '', attachments: [] }, { text: 'Prompt', attachments: images }).attachments)
    .toEqual(images.slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
  expect(withRefill({ text: '', attachments: [image('own.png')] }, { text: '', attachments: images }).attachments)
    .toEqual([image('own.png'), ...images.slice(0, MAX_ATTACHMENTS_PER_MESSAGE - 1)]);
});


it('removes the regenerable opening budget when replacing a user turn without refilling it', () => {
  const entries = entriesOf([
    said(1, 'turn-0', [{ presentation: 'user', text: 'Earlier', attachments: [] }]),
    ended(2, 'turn-0'),
    said(3, 'turn-1', [
      { presentation: 'system_planner_turn_budget', text: 'Frozen context', attachments: [] },
      { presentation: 'system_planner_context_usage', text: 'Frozen usage', attachments: [] },
      { presentation: 'user', text: 'User says:\nPrompt', attachments: [image('a.png')] },
    ]),
    answer(4, 'turn-1', 'Reply'),
    ended(5, 'turn-1'),
  ]);
  const id = entries.at(-1)!.id;
  expect(editedTurnRefill(entries, id)).toEqual({ text: 'Prompt', attachments: [image('a.png')] });
  expect([...editedTurnMessageIds(entries, id)]).toEqual(['3:2']);
  expect(withoutEditedTurn(entries, id)).toEqual(entries.slice(0, 2));
});


it('preserves preceding one-shot System events and never refills budget-only input', () => {
  const system = { presentation: 'system' as const, text: 'Previous timeout', attachments: [] };
  const budget = { presentation: 'system_planner_turn_budget' as const, text: 'Frozen context', attachments: [] };
  const entries = entriesOf([said(1, 'turn-1', [system, budget,
    { presentation: 'user', text: 'Prompt', attachments: [] }]), ended(2, 'turn-1')]);
  expect(withoutEditedTurn(entries, 'outcome-2')).toEqual(entries.slice(0, 1));
  expect(editedTurnRefill(entries, 'outcome-2')).toEqual({ text: 'Prompt', attachments: [] });
  const automatic = entriesOf([said(1, 'turn-1', [budget]), ended(2, 'turn-1')]);
  expect(editedTurnRefill(automatic, 'outcome-2')).toBeNull();
  expect(withoutEditedTurn(automatic, 'outcome-2')).toBe(automatic);
});

it('tracks quoted refs in composer emptiness, equality, refill deduplication, and sent-message restoration', () => {
  const reportRef: PergaRef = { kind: 'report', trackId: 'trk_1', blockId: 'b_1', heading: 'Thesis', quote: 'Key claim' };
  const fileRef: PergaRef = { kind: 'file', path: 'src/model.py', line: 12, endLine: 18, quote: 'gm = 0.735' };

  expect(isComposerEmpty({ text: '  ', attachments: [], refs: [reportRef] })).toBe(false);
  expect(isSameComposer({ text: '', attachments: [], refs: [reportRef] }, { text: '', attachments: [], refs: [fileRef] })).toBe(false);

  const merged = withRefill(
    { text: 'Draft', attachments: [], refs: [reportRef] },
    { text: 'Restored', attachments: [], refs: [reportRef, fileRef] },
  );
  expect(merged).toEqual({ text: 'Draft\n\nRestored', attachments: [], refs: [reportRef, fileRef] });

  const serialized = serializeMessageWithRefs([reportRef, fileRef], 'Please recalculate');
  expect(composerContentFromSentMessage(serialized, [image('a.png')])).toEqual({
    text: 'Please recalculate',
    attachments: [image('a.png')],
    refs: [reportRef, fileRef],
  });
});
