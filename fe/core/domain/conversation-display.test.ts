import { describe,it,expect } from 'vitest';
import { currentResponseMessage, lastResponseEntryIndex, latestUserMessage } from './conversation-actions.js';
import { buildConversationTranscript, conversationItemsOperation, conversationPendingQueue, conversationRunOperation, sessionPreviewOperation } from './conversation-display.js';
describe('system wake projection', () => {
  it.each([
    ['system', undefined, 'system'],
    ['system', 'system_mail', 'system_mail'],
    ['system', 'user', 'system'],
    ['system', 'invalid', 'system'],
    ['wake', 'system_report_edited', 'system_report_edited'],
    ['scheduler', undefined, 'system'],
  ])('renders %s with presentation %s as a System observation', (triggerKind, presentation, expected) => {
    const page = conversationItemsOperation('session', null).responseSchema.parse({
      session: { id: 'session', trackId: 'track', provider: 'codex', contextUsage: null, createdAtMs: 1, updatedAtMs: 1 },
      state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false, items: [{ id: 1, sessionId: 'session', turnId: 'turn', kind: 'user',
        payload: { content: 'Wake notice', triggerKind, presentation }, createdAtMs: 2 }],
    });
    expect(page.items[0].source).toEqual({ kind: 'system', observation_id: '1', presentation: expected,
      text: 'Wake notice', created_at_ms: 2 });
  });
});

it('rejects old run objects and raw arrays at the canonical run boundary', () => {
  const operation = conversationRunOperation('a/b');
  expect(operation.path).toBe('/api/v1/sessions/a%2Fb/items?afterId=0&limit=1');
  for (const value of [[], { card_id: 'card', phase: 'idle' }]) expect(operation.responseSchema.safeParse(value).success).toBe(false);
});

it('requests a bounded window of the latest session items for link previews', () => {
  expect(sessionPreviewOperation('a/b')).toMatchObject({
    method: 'GET',
    path: '/api/v1/sessions/a%2Fb/items?afterId=0&limit=12&latest=true',
  });
});

it('omits legacy Undo boundaries and preserves the plain reset divider', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse({
    session: { id: 'session', trackId: 'track', provider: 'codex', contextUsage: null, createdAtMs: 1, updatedAtMs: 2 },
    state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
    items: [{ id: 1, sessionId: 'session', turnId: null, kind: 'epoch_boundary',
      payload: { epoch: 1, reason: 'rollback' }, createdAtMs: 1 },
    { id: 2, sessionId: 'session', turnId: null, kind: 'epoch_boundary',
      payload: { epoch: 2, reason: 'reset_context' }, createdAtMs: 2 }],
  });
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { id: 'system:epoch-2', author: 'system', text: 'Context reset · Epoch 2' },
  ]);
});

it('retains archived interrupted inputs in order before the reset boundary', () => {
  const content = 'Original\n  exact text <@person>'; const wake = '{"event":"mail","text":"Wake\\nbody"}';
  const page = conversationItemsOperation('session', null).responseSchema.parse({
    session: { id: 'session', trackId: 'track', provider: 'codex', contextUsage: null, createdAtMs: 1, updatedAtMs: 2 },
    state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
    items: [
      { id: 1, sessionId: 'session', turnId: null, kind: 'user', payload: { v: 1, content, inputId: 'input', epoch: 1, status: 'interrupted', archived: true, reason: 'session_reset' }, createdAtMs: 1 },
      { id: 2, sessionId: 'session', turnId: null, kind: 'system', payload: { v: 1, content: wake, wakeId: 'wake', wakeKind: 'mail', epoch: 1, status: 'interrupted', archived: true, reason: 'session_reset' }, createdAtMs: 2 },
      { id: 3, sessionId: 'session', turnId: null, kind: 'epoch_boundary', payload: { epoch: 2, reason: 'reset_context' }, createdAtMs: 3 },
    ],
  });
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { author: 'human', text: content, deliveryError: 'Interrupted · Unsent' },
    { author: 'system', text: wake, label: 'Interrupted · Unsent' },
    { id: 'system:epoch-3', text: 'Context reset · Epoch 2' },
  ]);
});

it('keeps an exhausted wake visible with its original payload and failure reason', () => {
  const content = '{"event":"task_settled"}';
  const page = conversationItemsOperation('session', null).responseSchema.parse({
    session: { id: 'session', trackId: 'track', provider: 'codex', contextUsage: null, createdAtMs: 1, updatedAtMs: 2 },
    state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
    items: [{ id: 1, sessionId: 'session', turnId: null, kind: 'system', payload: { v: 1, content, wakeId: 'wake', wakeKind: 'task_settled', status: 'interrupted', archived: true, reason: 'max_attempts_exceeded' }, createdAtMs: 1 }],
  });
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { author: 'system', text: content, label: 'Wake delivery failed · Retry limit reached' },
  ]);
});

const pergaPage = (items: unknown[], extra = {}) => ({
  session: { id: 'session', trackId: 'track', provider: 'codex', nativeThreadId: 'native-thread', epoch: 2,
    contextUsage: null, createdAtMs: 1, updatedAtMs: 10 },
  state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false, items, ...extra,
});

it('distinguishes the owner, local sessions and cross-Track authors', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    {}, { authorSessionId: 'local', authorTrackId: 'track', authorSessionTitle: 'Reviewer' },
    { authorSessionId: 'peer', authorTrackId: 'other', authorTrackTitle: 'Release', authorIsLead: true },
    { authorSessionId: 'blank', authorTrackId: 'fallback', authorTrackTitle: '   ', authorIsLead: true },
    { authorSessionId: 'deleted' },
  ].map((author, i) => ({ id: i + 1, createdAtMs: i, sessionId: 'session', turnId: null,
    kind: 'user', payload: { content: 'Update', ...author } }))));
  const entries = buildConversationTranscript(page.items, null, true);
  expect(entries).toMatchObject([
    { author: 'you' },
    { author: 'human', human: { userId: 'local', sessionId: 'local', displayName: 'From Reviewer' } },
    { author: 'human', human: { userId: 'peer', sessionId: 'peer', displayName: 'From Track "Release" · Primary' } },
    { author: 'human', human: { userId: 'blank', sessionId: 'blank', displayName: 'From Track "fallback" · Primary' } },
    { author: 'human', human: { userId: 'deleted', displayName: 'From Conversation' } },
  ]);
  expect(entries[0]).not.toHaveProperty('human.sessionId');
  expect(entries[4]).not.toHaveProperty('human.sessionId');
});

it('labels queued peers like transcript authors and leaves owner messages unlabeled', () => {
  const authors = [
    undefined,
    { sessionId: 'local', trackId: 'track', sessionTitle: ' Reviewer ' },
    { sessionId: 'peer', trackId: 'other', trackTitle: ' Release ', isLead: true },
    { sessionId: 'blank', trackId: 'fallback', trackTitle: '   ', isLead: true },
    { sessionId: 'deleted' },
  ];
  const queuedMessages = authors.map((author, i) => ({ id: String(i), text: 'Update', queuedAtMs: i, state: 'waiting', author }));
  const run = conversationRunOperation('session').responseSchema.parse(pergaPage([], { queuedMessages }));
  const [owner, ...peers] = conversationPendingQueue(run);
  expect(owner).not.toHaveProperty('author_label');
  expect(owner).not.toHaveProperty('author_session_id');
  expect(peers.map(entry => entry.author_session_id)).toEqual(['local', 'peer', 'blank', undefined]);
  expect(peers[3]).not.toHaveProperty('author_session_id');
  expect(peers.map(entry => entry.author_label)).toEqual([
    'From Reviewer', 'From Track "Release" · Primary', 'From Track "fallback" · Primary', 'From Conversation',
  ]);
});

it.each([
  ['Lead', 'Primary'], [' Lead ', 'Primary'], ['  ', 'Primary'], [undefined, 'Primary'], ['Coordinator', 'Coordinator'],
])('uses the same local primary label for title %j in the transcript and queue', (sessionTitle, label) => {
  const author = { sessionId: 'local', trackId: 'track', isLead: true, sessionTitle };
  const payload = { content: 'Update', authorSessionId: 'local', authorTrackId: 'track', authorIsLead: true, authorSessionTitle: sessionTitle };
  const data = pergaPage([{ id: 1, createdAtMs: 1, sessionId: 'session', turnId: null, kind: 'user', payload }], {
    queuedMessages: [{ id: 'q', text: 'Next', queuedAtMs: 2, state: 'waiting', author }],
  });
  const page = conversationItemsOperation('session', null).responseSchema.parse(data);
  const run = conversationRunOperation('session').responseSchema.parse(data);
  expect(buildConversationTranscript(page.items, null)[0]).toMatchObject({ human: { displayName: `From ${label}` } });
  expect(conversationPendingQueue(run)[0].author_label).toBe(`From ${label}`);
});

it('keeps Copy and Regenerate on the completed response when a steered wake arrives', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    { kind: 'user', payload: { content: 'Prompt' } },
    { kind: 'assistant_text', payload: { text: 'Reply' } },
    { kind: 'turn_outcome', payload: { status: 'completed' } },
    { kind: 'user', payload: { triggerKind: 'wake', presentation: 'system_mail', content: 'Mail', steered: true, sequence: 4 } },
  ].map((item, i) => ({ ...item, id: i + 1, createdAtMs: i + 1, sessionId: 'session', turnId: 'turn' }))));
  const turns = buildConversationTranscript(page.items, null, true);
  expect(turns[3]).toMatchObject({ author: 'system', label: 'Mail', supplemental: true, observation: { sequence: 4, turnId: 'turn', completed: true } });
  expect(lastResponseEntryIndex(turns)).toBe(2);
  expect(currentResponseMessage(turns, true)).toBe(turns[1]);
  expect(latestUserMessage(turns)).toBe(turns[0]);
  const beforeOutcome = [turns[0], turns[1], turns[3], turns[2]];
  expect(currentResponseMessage(beforeOutcome, true)).toBe(turns[1]);
  expect(latestUserMessage(beforeOutcome)).toBe(turns[0]);
});

it('projects a compaction as a quiet system event with its recorded epoch', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    { id: 1, sessionId: 'session', turnId: null, kind: 'epoch_boundary', createdAtMs: 2, payload: { reason: 'compacted', epoch: 2 } },
  ]));
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { id: 'system:epoch-1', author: 'system', label: 'Context compacted', text: 'Context compacted · Epoch 2', quiet: true },
  ]);
});
it.each(['loaded', 'refreshed', 'cleared'])('projects %s memory context as a quiet system observation', (mode) => {
  const content = mode === 'cleared' ? 'Memory is now empty (previous entries were removed).' : `Memory context ${mode} (2 entries).`;
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    { id: 1, sessionId: 'session', turnId: 'turn', kind: 'system', createdAtMs: 2,
      payload: { v: 1, kind: 'memory_context', mode, entryCount: mode === 'cleared' ? 0 : 2, content } },
  ]));
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { id: 'system:1', author: 'system', label: `Memory context ${mode}`, text: content, quiet: true },
  ]);
});
const item = (id: number, kind: string, payload: unknown, turnId: string | null = 'turn') =>
  ({ id, sessionId: 'session', turnId, kind, payload, createdAtMs: id });

it('attributes a historical local-owner message to the verified owner', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'user', { inputId: 'before-auth', content: 'Historical message' }),
  ]));
  expect(buildConversationTranscript(page.items, 'new-owner-id', true)).toMatchObject([
    { author: 'you', human: { userId: 'local-owner' } },
  ]);
  expect(buildConversationTranscript(page.items, 'member-id', false)).toMatchObject([{ author: 'human' }]);
});

it('projects SessionItemDto speech, thinking, tools and outcomes directly without provider envelopes', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'user', { inputId: 'message', content: '  exact\nwords  ', steered: true }),
    item(2, 'thinking', { text: 'Reasoning\nverbatim' }),
    item(3, 'tool_call', { callId: 'call', name: 'custom_tool', args: { query: 'input' } }),
    item(4, 'tool_result', { callId: 'call', output: 'Tool result', isError: false }),
    item(5, 'assistant_text', { text: '  Exact\nreply  ' }),
    item(6, 'turn_outcome', { status: 'completed' }),
  ]));
  const entries = buildConversationTranscript(page.items, 'local-owner');
  expect(entries).toMatchObject([
    { author: 'you', text: '  exact\nwords  ', supplemental: true, human: { messageId: 'message' } },
    { author: 'activity', verb: 'Thought', content: 'Reasoning\nverbatim' },
    { author: 'activity', verb: 'Called', tool: 'custom_tool', state: 'done', atMs: 4,
      content: 'Input\n{\n  "query": "input"\n}\n\nOutput\nTool result' },
    { author: 'agent', text: '  Exact\nreply  ', nativeTurn: { threadId: 'native-thread', turnId: 'turn' } },
    { author: 'turn', status: 'completed', turnId: 'turn' },
  ]);
  for (const row of page.items) {
    expect(row.source).not.toHaveProperty('item.method');
    expect(row.source).not.toHaveProperty('item.params');
    expect(row.source.kind).not.toBe('native');
  }
});

it('keeps a running tool identity stable when its result arrives and preserves failed output', () => {
  const call = item(1, 'tool_call', { callId: 'call', name: 'custom', args: {} });
  const read = (items: unknown[]) => buildConversationTranscript(conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items)).items, null);
  const running = read([call])[0];
  const failed = read([call, item(2, 'tool_result', { callId: 'call', output: 'Failure\nverbatim', isError: true })])[0];
  expect(running).toMatchObject({ author: 'activity', state: 'running' });
  expect(failed).toMatchObject({ id: running.id, author: 'activity', state: 'failed', content: 'Error\nFailure\nverbatim' });
});

it('keeps a failed tool in place when the steer and result are in the next 60 rows', () => {
  const latest = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(2, 'assistant_text', { text: 'Progress', sequence: 2 }),
    item(3, 'user', { content: 'Add tests', steered: true, sequence: 2 }),
    item(4, 'tool_result', { callId: 'x', isError: true, output: 'Denied' }),
    ...Array.from({ length: 28 }, (_, n) => [
      item(5 + n * 2, 'tool_call', { callId: String(n) }),
      item(6 + n * 2, 'tool_result', { callId: String(n) }),
    ]).flat(),
    item(61, 'assistant_text', { text: 'Done' }),
  ], { hasMoreBefore: true }));
  const older = conversationItemsOperation('session', latest.next_cursor).responseSchema.parse(pergaPage([
    item(1, 'tool_call', { callId: 'x', name: 'test', sequence: 1 }),
  ]));
  const transcript = buildConversationTranscript([...older.items, ...latest.items], null);
  expect(transcript.slice(0, 3)).toMatchObject([
    { author: 'activity', state: 'failed', detail: 'Denied' }, { text: 'Progress' }, { supplemental: true },
  ]);
});

it('associates a runtime result only with a unique unresolved call', () => {
  const call = item(1, 'tool_call', { callId: 'x', name: 'inspect' });
  const other = item(2, 'tool_call', { callId: 'x', name: 'inspect' }, 'other');
  const result = item(3, 'tool_result', { callId: 'x', isError: true, output: 'Late error' }, null);
  const project = (items: unknown[]) => buildConversationTranscript(
    conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items)).items, null);
  expect(project([call, result])).toMatchObject([{ state: 'failed', detail: 'Late error' }]);
  expect(project([call, other, result])).toMatchObject([{ state: 'running' }, { state: 'running' }]);
  expect(project([call, other, result, item(4, 'tool_result', { callId: 'x' }, 'other')]))
    .toMatchObject([{ state: 'failed' }, { state: 'done' }]);
});

it('matches repeated runtime calls in transcript order across pages, never backwards', () => {
  const page = (items: unknown[]) => conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items)).items;
  const older = page([
    item(1, 'tool_result', { callId: 'x', output: 'Orphan' }, null),
    item(2, 'tool_call', { callId: 'x', name: 'read' }, null),
    item(3, 'tool_result', { callId: 'x', output: 'Denied', isError: true }, null),
  ]);
  const newer = page([
    item(4, 'tool_call', { callId: 'x', name: 'retry' }, null),
    item(5, 'tool_result', { callId: 'x', output: 'Success' }, null),
  ]);
  const entries = buildConversationTranscript([...newer, ...older], null);
  expect(entries).toMatchObject([{ state: 'failed', detail: 'Denied' }, { state: 'done', content: 'Output\nSuccess' }]);
  expect(entries[0].id).not.toBe(entries[1].id);
});

it('allows a late completion recorded in a later turn only for one open call', () => {
  const call = item(1, 'tool_call', { callId: 'x' });
  const other = item(2, 'tool_call', { callId: 'x' }, 'other');
  const result = item(3, 'tool_result', { callId: 'x', output: 'Late', isError: true }, 'later');
  const read = (rows: unknown[]) => buildConversationTranscript(
    conversationItemsOperation('session', null).responseSchema.parse(pergaPage(rows)).items, null);
  expect(read([call, result])).toMatchObject([{ state: 'failed', detail: 'Late' }]);
  expect(read([call, other, result])).toMatchObject([{ state: 'running' }, { state: 'running' }]);
  expect(read([call, other, { ...result, turnId: 'other' }])).toMatchObject([{ state: 'running' }, { state: 'failed' }]);
});

it('does not pair a late result across a context reset or without a call ID', () => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'tool_call', { callId: 'x' }),
    item(2, 'epoch_boundary', { reason: 'reset_context', epoch: 2 }, null),
    item(3, 'tool_result', { callId: 'x' }, 'new'),
    item(4, 'tool_call', { callId: '' }, 'new'),
    item(5, 'tool_result', { callId: '' }, 'new'),
  ]));
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { state: 'running' }, { text: 'Context reset · Epoch 2' }, { state: 'running' },
  ]);
});

it('bounds tool inputs and results in the cached pages before a match is available', () => {
  const large = 'x'.repeat(256 * 1024);
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'tool_call', { callId: 'x', name: 'test', args: { text: large } }),
    item(2, 'tool_result', { callId: 'y', isError: true, output: { message: large } }),
    item(3, 'tool_result', { callId: 'z', isError: true, output: 'Access denied\n' + large }),
  ]));
  for (const row of page.items) expect(JSON.stringify(row).length).toBeLessThan(34_000);
  expect(page.items[2].source).toMatchObject({ detail: 'Access denied' });
});

it('projects active-turn failures only when their persisted outcome is missing', () => {
  const activeTurn = { id: 'turn', sessionId: 'session', turnIndex: 1, epoch: 2, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user',
    status: 'interrupted', errorText: 'Stopped', startedAtMs: 1, completedAtMs: 9 };
  for (const items of [[], [item(1, 'turn_outcome', { status: 'interrupted', error: 'Stopped' })]]) {
    const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items, { activeTurn }));
    expect(buildConversationTranscript(page.items, null)).toMatchObject([{ author: 'turn', status: 'interrupted', text: 'Stopped' }]);
    expect(page.items).toHaveLength(1);
  }
});

it('keeps cursor ordering and page boundaries without fabricating persisted item identities', () => {
  const data = pergaPage(Array.from({ length: 65 }, (_, index) => item(index + 1, 'assistant_text', { text: String(index + 1) })));
  const latest = conversationItemsOperation('session', null).responseSchema.parse(data);
  expect(latest.items).toHaveLength(60);
  expect(latest.next_cursor?.position).toBe(6);
  const earlier = conversationItemsOperation('session', latest.next_cursor).responseSchema.parse(data);
  expect(buildConversationTranscript(earlier.items, null).map(entry => 'text' in entry ? entry.text : '')).toEqual(['1', '2', '3', '4', '5']);
  expect(earlier.next_cursor).toBeNull();
});

it.each(['user_ask', 'perga_user_ask', 'perga:user_ask', 'perga:perga_user_ask'])(
  'renders successful %s questions as speech and incomplete or refused calls as activities', (name) => {
    const call = item(1, 'tool_call', { callId: 'ask', name, args: { questions: [{ title: ' Choose ', options: [' A ', 'B'] }] } });
    const read = (items: unknown[]) => buildConversationTranscript(conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items)).items, null);
    expect(read([call])).toMatchObject([{ author: 'activity', state: 'running' }]);
    expect(read([call, item(2, 'tool_result', { callId: 'ask', output: {}, isError: false })]))
      .toMatchObject([{ author: 'agent', origin: 'ask', text: 'Choose (A / B)' }]);
    expect(read([call, item(2, 'tool_result', { callId: 'ask', output: 'Refused', isError: true })]))
      .toMatchObject([{ author: 'activity', state: 'failed', detail: 'Refused' }]);
  },
);

it.each(['publish_pr', 'vcs_publish_pr', 'vcs:publish_pr', 'vcs:vcs_publish_pr'])(
  'renders %s as a PR publication', (name) => {
    const page = conversationItemsOperation('session', null).responseSchema.parse(
      pergaPage([item(1, 'tool_call', { callId: 'publish', name })]),
    );
    expect(buildConversationTranscript(page.items, null)).toMatchObject([
      { author: 'activity', verb: 'Publishing the PR', tool: name },
    ]);
  },
);

it.each(['task_list', 'task_ls', 'perga_task_ls', 'perga:perga_task_ls'])('renders %s as reading the plan', (name) => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'tool_call', { callId: 'tasks', name }),
    item(2, 'tool_result', { callId: 'tasks', output: [], isError: false }),
  ]));
  expect(buildConversationTranscript(page.items, null)).toMatchObject([
    { author: 'activity', verb: 'Read plan', state: 'done', tool: name },
  ]);
});

it.each([
  ['area_list', {}, 'Listing areas', 'Listed areas', null],
  ['perga_track_list', { area: 'Research', query: 'paper' }, 'Listing tracks', 'Listed tracks', 'Research'],
  ['track_list', { query: 'report digest' }, 'Listing tracks', 'Listed tracks', 'report digest'],
  ['track_list', { area: '*' }, 'Listing tracks', 'Listed tracks', 'all areas'],
  ['track_list', {}, 'Listing tracks', 'Listed tracks', null],
  ['perga_report_read', { trackId: 'trk_peer' }, 'Reading report', 'Read report', 'trk_peer'],
  ['report_read', {}, 'Reading report', 'Read report', null],
  ['report_read', { trackId: '  ' }, 'Reading report', 'Read report', null],
] as const)('renders running and completed %s activities', (name, args, running, done, target) => {
  const call = item(1, 'tool_call', { callId: 'discovery', name, args });
  const result = item(2, 'tool_result', { callId: 'discovery', output: {}, isError: false });
  const project = (items: unknown[]) => buildConversationTranscript(
    conversationItemsOperation('session', null).responseSchema.parse(pergaPage(items)).items, null);

  expect(project([call])).toMatchObject([{ author: 'activity', verb: running, state: 'running', target }]);
  expect(project([call, result])).toMatchObject([{ author: 'activity', verb: done, state: 'done', target }]);
});

it('bounds thinking and tool disclosures without losing failure evidence', () => {
  const rows = [item(1, 'thinking', { text: 'x'.repeat(40_000) }),
    item(2, 'tool_call', { callId: 'call', name: 'custom' }), item(3, 'tool_result', { callId: 'call', isError: true, output: 'y'.repeat(40_000) })];
  const entries = buildConversationTranscript(conversationItemsOperation('session', null).responseSchema.parse(pergaPage(rows)).items, null);
  for (const entry of entries) {
    if (entry.author !== 'activity') throw new Error('Expected activity');
    expect(entry.content?.length).toBeLessThan(33_000);
    expect(entry.content).toContain('(truncated)');
  }
});

it('preserves persisted turn metadata and user turn ids without adding nativeTurn boundaries to user entries', () => {
  const turn1 = { id: 'trn_1', sessionId: 'session', turnIndex: 1, epoch: 1, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user', status: 'completed', startedAtMs: 1000, completedAtMs: 5000 };
  const turn2 = { id: 'trn_2', sessionId: 'session', turnIndex: 2, epoch: 1, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user', status: 'failed', startedAtMs: 6000, completedAtMs: 9000, errorText: 'Boom' };
  const page = conversationItemsOperation('session', null).responseSchema.parse({
    ...pergaPage([
      { id: 1, sessionId: 'session', turnId: 'trn_1', kind: 'user', payload: { content: 'First' }, createdAtMs: 1000 },
      { id: 2, sessionId: 'session', turnId: 'trn_1', kind: 'assistant_text', payload: { text: 'Reply 1' }, createdAtMs: 5000 },
      { id: 3, sessionId: 'session', turnId: 'trn_2', kind: 'user', payload: { content: 'Second' }, createdAtMs: 6000 },
    ], { lastTurn: turn2 }),
    turns: [turn1, turn2],
  });
  expect(page.turns).toEqual([turn1, turn2]);
  const entries = buildConversationTranscript(page.items, null);
  expect(entries[0]).toMatchObject({ author: 'human', text: 'First', sessionTurnId: 'trn_1' });
  expect(entries[0]?.nativeTurn).toBeUndefined();
  expect(entries[1]).toMatchObject({ author: 'agent', text: 'Reply 1', nativeTurn: { turnId: 'trn_1' } });
  expect(entries[2]).toMatchObject({ author: 'human', text: 'Second', sessionTurnId: 'trn_2' });
});

it.each([
  { input: 'x'.repeat(40_000), output: 'Write failed\nPath denied', expected: 'Error\nWrite failed\nPath denied', isError: true },
  { input: 'run tests', output: 'Write failed\n' + 'y'.repeat(40_000), expected: 'Error\nWrite failed', isError: true },
  { input: 'x'.repeat(40_000), output: 'Saved', expected: 'Output\nSaved', isError: false },
])('keeps both sides of a long tool disclosure ($expected)', ({ input, output, expected, isError }) => {
  const page = conversationItemsOperation('session', null).responseSchema.parse(pergaPage([
    item(1, 'tool_call', { callId: 'x', args: input }),
    item(2, 'tool_result', { callId: 'x', output, isError }),
  ]));
  const [entry] = buildConversationTranscript(page.items, null);
  if (entry.author !== 'activity') throw new Error('Expected tool activity');
  expect(entry.detail).toBe(isError ? 'Write failed' : null);
  expect(entry.content).toContain(expected);
  expect(entry.content).toContain('Input\n' + input.slice(0, 9));
  expect(entry.content?.length).toBeLessThan(33_000);
});
