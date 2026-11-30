import { expect, it } from 'vitest';
import type { Conversation } from '../domain/conversation.js';
import { deriveConversationList } from './conversation-list.js';

const conversation = (id: string): Conversation => ({ id, provider: 'codex', trackId: 'work', title: id,
  kind: 'agent', isLead: false, state: 'running', updatedAt: 1 });

it.each(['Lead', null])('pins Primary above newer conversations and uses the track title when its title is %s', title => {
  const primary = { ...conversation('primary'), isLead: true, title, trackTitle: 'Release planning' };
  const rows = deriveConversationList({
    conversations: [conversation('older'), { ...conversation('newer'), updatedAt: 3 }, primary],
    cards: {},
  });
  expect(rows.map(row => row.name)).toEqual(['Release planning', 'newer', 'older']);
});

it('keeps questions, failures and unread distinct from idle session state', () => {
  const rows = deriveConversationList({ conversations: ['input', 'failed', 'unread', 'idle'].map(conversation),
    cards: { input: 'input', failed: 'failed' }, unreadIds: new Set(['unread']) });
  expect(rows.map(row => [row.name, row.activity])).toEqual([
    ['input', 'attention'], ['failed', 'failed'], ['unread', 'unread'], ['idle', 'quiet'],
  ]);
});

it('uses the authoritative failure verdict for every conversation', () => {
  const rows = deriveConversationList({ conversations: [conversation('one')], cards: { one: 'failed' },
    awaitingInputIds: new Set(['one']) });
  expect(rows[0]).toMatchObject({ activity: 'failed' });
});


it('uses explicit pending-question ownership without changing other conversations or failure precedence', () => {
  const rows = deriveConversationList({ conversations: ['owner', 'other', 'broken'].map(conversation),
    cards: { owner: 'working', other: 'working', broken: 'failed' }, unreadIds: new Set(['owner']),
    awaitingInputIds: new Set(['owner', 'broken']),
  });
  expect(rows.map(row => [row.name, row.activity])).toEqual([
    ['owner', 'attention'], ['other', 'working'], ['broken', 'failed'],
  ]);
});

it('orders the mobile switcher by activity, using Primary and recency to break ties', () => {
  const conversations = [
    { ...conversation('primary'), isLead: true },
    { ...conversation('recent-worker'), updatedAt: 4 },
    ...['unread', 'quiet', 'failed', 'waiting', 'worker'].map(conversation),
  ];
  const rows = deriveConversationList({ conversations, order: 'activity-first',
    cards: { failed: 'failed', waiting: 'input', worker: 'working', 'recent-worker': 'working' },
    unreadIds: new Set(['unread']) });
  expect(rows.map(row => row.name)).toEqual(['failed', 'waiting', 'recent-worker', 'worker', 'unread', 'primary', 'quiet']);
});
