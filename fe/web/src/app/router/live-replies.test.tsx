// Replies read through the production router using the v1 session items resource.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { SessionItemsPageDto } from '../../../../core/api/perga-v1.ts';
import { REPORT_READ_TOOLS } from '../../../../core/keys/mcp-tools.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureSession } from './session-contract-fixture.ts';
import { sessionItem, sessionPage, sessionTurn } from './conversation-session-data.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { decodeEventFrame } from '../../../../core/events/protocol.ts';
import { initialEventState, reduceEventFrame } from '../../../../core/events/reducer.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';

const SESSION = 'daily-planner';
function setup(initial: SessionItemsPageDto, maxHistoryReads = Infinity) {
  let historyReads = 0;
  let page = initial;
  let failHistory = false;
  const fixture = renderDailyFixture({ initial: '/track/daily?panel=conversations', extraPlanner: true, reply: request => {
    if (!request.path.includes(`/sessions/${SESSION}/items?`)) return undefined;
    if (request.path.includes('limit=60')) {
      historyReads++;
      if (failHistory || historyReads > maxHistoryReads) return { status: 503, statusText: 'Unavailable', body: null };
    }
    return { status: 200, statusText: 'OK', body: page };
  } });
  return { ...fixture, historyReads: () => historyReads, page: (value: SessionItemsPageDto) => { page = value; }, fail: (failed = true) => { failHistory = failed; },
    refresh: async () => { await act(async () => {
      await fixture.client.invalidateQueries({ queryKey: queryKeys.plannerRun(SESSION) });
      await fixture.client.invalidateQueries({ queryKey: queryKeys.harnessItems(SESSION) });
    }); } };
}
function streamTo(fixture: ReturnType<typeof setup>) {
  return (kind: string, sequence: number, segment: number, payload: object) => {
    const frame = decodeEventFrame({ kind, eventId: null, trackId: 'daily', createdAtMs: sequence,
      payload: { sessionId: SESSION, turnId: 'turn-1', sequence, segment, ...payload } });
    if (frame.status !== 'ready') throw new Error('Expected decoded stream event');
    applyEventEffects(fixture.client, reduceEventFrame(initialEventState(3, 42), frame.frame).effects);
  };
}
function runningPage() {
  return sessionPage(fixtureSession(SESSION, 'daily', { status: 'running' }),
    [sessionItem(SESSION, 1, 'question', 'user'), sessionItem(SESSION, 2, 'Stored answer')], sessionTurn(SESSION));
}
async function open(name = 'Daily Planner conversation') {
  const close = screen.queryByRole('button', { name: 'Close conversation' });
  if (close !== null) fireEvent.click(close);
  fireEvent.click(await screen.findByRole('button', { name: `Conversation ${name}` }));
  await screen.findByRole('complementary', { name });
}
const historyTexts = () => [...document.querySelectorAll('[data-nc-thread] [data-nc-turn]')].map(el => el.textContent);
afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

it('renders persisted replies once while the v1 live read returns the same session page', async () => {
  const fixture = setup(runningPage());
  await open();
  await screen.findByText('Stored answer');
  await screen.findByRole('button', { name: 'Stop' });
  await waitFor(() => expect(fixture.requests.some(request => request.path.includes('limit=1'))).toBe(true));
  expect(historyTexts()).toEqual(['question', 'Stored answer']);
});
it('refreshes stored reply text without appending a duplicate', async () => {
  const fixture = setup(runningPage());
  await open();
  await screen.findByText('Stored answer');
  fixture.page(sessionPage(fixtureSession(SESSION, 'daily', { status: 'running' }),
    [sessionItem(SESSION, 1, 'question', 'user'), sessionItem(SESSION, 2, 'Updated answer')], sessionTurn(SESSION)));
  await fixture.refresh();
  await screen.findByText('Updated answer');
  expect(screen.queryByText('Stored answer')).toBeNull();
  expect(historyTexts()).toEqual(['question', 'Updated answer']);
});

it('keeps earlier progress above a steer and retires only the matching live message', async () => {
  const makePage = (finished: boolean) => ({
    ...runningPage(),
    items: [
      { ...sessionItem(SESSION, 1, 'Check files', 'user'), messageStatus: 'processing' as const },
      { ...sessionItem(SESSION, 2, 'Checking files'), payload: { text: 'Checking files', sequence: 1 } },
      { ...sessionItem(SESSION, 3, 'Add tests', 'user'), messageStatus: 'processing' as const,
        payload: { content: 'Add tests', inputId: 'input-3', steered: true } },
      ...(finished ? [{ ...sessionItem(SESSION, 4, 'Including tests'), payload: { text: 'Including tests', sequence: 2 } }] : []),
    ],
    activity: { turnId: 'turn-1', sequence: 2, reset: false, truncated: false, events: [],
      text: 'Checking filesIncluding tests', textSegments: [{ sequence: 1, offset: 0, length: 14 }, { sequence: 2, offset: 0, length: 15 }] },
  });
  const fixture = setup(makePage(false));
  await open();
  await screen.findByText('Add tests');
  const order = ['Check files', 'Checking files', 'Add tests', 'Including tests'];
  await waitFor(() => expect(historyTexts()).toEqual(order));
  expect(screen.getByText('Steer')).toBeTruthy();
  expect(screen.queryByText('Processing')).toBeNull();
  fixture.page(makePage(true));
  await fixture.refresh();
  expect(historyTexts()).toEqual(order);
});

it('joins WebSocket deltas to the right snapshot segment and updates a tool above the steer', async () => {
  const page = {
    ...runningPage(),
    items: [
      sessionItem(SESSION, 1, 'Start', 'user'),
      { ...sessionItem(SESSION, 2, 'First'), payload: { sequence: 1, text: 'First' } },
      { ...sessionItem(SESSION, 3, '', 'tool_call'), payload: { sequence: 2, name: REPORT_READ_TOOLS[0], callId: 'x' } },
      { ...sessionItem(SESSION, 4, '', 'user'), payload: { inputId: 'b', content: 'Also review', steered: true } },
    ],
    activity: { turnId: 'turn-1', sequence: 3, reset: false, truncated: false, events: [],
      text: 'FirstNext', textSegments: [{ sequence: 1, offset: 0, length: 5 }, { sequence: 3, offset: 0, length: 4 }] },
  };
  const fixture = setup(page);
  const emit = streamTo(fixture);
  await open();
  await screen.findByText('Next');
  act(() => {
    emit('session.text_delta', 1, 1, { offset: 0, delta: 'First' });
    emit('session.text_delta', 3, 3, { offset: 0, delta: 'Next' });
    emit('session.tool_progress', 4, 2, { phase: 'completed', callId: 'x', name: REPORT_READ_TOOLS[0] });
    emit('session.text_delta', 5, 3, { offset: 4, delta: ' step' });
    emit('session.text_delta', 5, 3, { offset: 4, delta: ' step' });
    emit('session.tool_progress', 6, 6, { phase: 'started', callId: 'y', name: REPORT_READ_TOOLS[0] });
    emit('session.text_delta', 7, 7, { offset: 0, delta: 'Last' });
  });
  await screen.findByText('Last');
  expect(historyTexts()).toEqual(['Start', 'First', 'Also review', 'Next step', 'Last']);
  const entries = [...document.querySelectorAll('[data-nc-thread] [data-nc-entry]')].map(el => el.textContent);
  const labels = ['Start', 'First', 'Read report', 'Also review', 'Next step', 'Reading report', 'Last'];
  expect(entries).toHaveLength(labels.length);
  labels.forEach((label, index) => expect(entries[index]).toContain(label));
});

it('keeps the remembered prefix during a reconnect when history is unavailable', async () => {
  const fixture = setup({ ...runningPage(), items: [
    sessionItem(SESSION, 1, 'Start', 'user'),
    { ...sessionItem(SESSION, 2, 'First'), payload: { sequence: 1, text: 'First' } },
    { ...sessionItem(SESSION, 3, '', 'user'), payload: { inputId: 'b', content: 'Add tests', steered: true, sequence: 1 } },
  ], activity: { turnId: 'turn-1', sequence: 2, reset: false, truncated: false, events: [],
    text: 'FirstNext', textSegments: [{ sequence: 1, offset: 0, length: 5 }, { sequence: 2, offset: 0, length: 4 }] } });
  await open();
  await screen.findByText('Next');
  fixture.fail();
  await act(async () => { await fixture.client.resetQueries({ queryKey: queryKeys.transcriptPrefix() }); });
  expect(historyTexts()).toEqual(['Start', 'First', 'Add tests', 'Next']);
});

// Fill a 60-row page. With a reset, the saved prefix extends past the visible Steer.
it.each([[58, false], [59, false], [60, false], [60, true]] as const)(
  'keeps saved progress off the live tail after %i late results (settle first = %s)', async (count, settleFirst) => {
    const steer = { ...sessionItem(SESSION, 62, '', 'user'), payload: { content: 'Add tests', steered: true, sequence: 61 } };
    const fixture = setup({ ...runningPage(), hasMoreBefore: true, items: [
      ...(count === 58 ? [{ id: 61, sessionId: SESSION, turnId: null, kind: 'epoch_boundary',
        payload: { epoch: 2, reason: 'reset_context' }, createdAtMs: 1 }] : []),
      ...(count < 60 ? [steer] : []),
      ...Array.from({ length: count }, (_, i) => ({ ...sessionItem(SESSION, 63 + i, '', 'tool_result'),
        payload: { callId: String(i), through: 62 + i } })),
    ], activity: { turnId: 'turn-1', sequence: 122, reset: false, truncated: false, events: [],
      text: 'FirstNext', textSegments: [{ sequence: count === 58 ? 62 : 61, offset: 0, length: 5 }, { sequence: 122, offset: 0, length: 4 }] } });
    await open();
    await screen.findByText('Next');
    const expected = count < 60 ? ['Add tests', 'Next'] : ['Next'];
    expect(historyTexts()).toEqual(expected);
    fixture.fail();
    const settle = async () => {
      const before = fixture.historyReads();
      fixture.page(sessionPage(fixtureSession(SESSION, 'daily')));
      await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.plannerRun(SESSION) }); });
      await waitFor(() => expect(fixture.historyReads()).toBeGreaterThan(before));
      expect(historyTexts()).toEqual(expected);
    };
    if (settleFirst) await settle();
    await act(async () => { await fixture.client.resetQueries({ queryKey: queryKeys.transcriptPrefix() }); });
    await waitFor(() => expect(fixture.client.getQueryState(queryKeys.conversationHistory(SESSION))?.status).toBe('error'));
    expect(historyTexts()).toEqual(expected);
    if (!settleFirst) {
      await open('Other conversation');
      await open();
      await screen.findByText('Next');
      expect(historyTexts()).toEqual(expected);
      await settle();
    }
    fixture.fail(false);
    await fixture.refresh();
    await waitFor(() => expect(historyTexts()).toEqual([]));
  });

it('keeps an earlier failure on its stored row when the next turn starts before history recovers', async () => {
  const call = { name: REPORT_READ_TOOLS[0], callId: 'x' };
  const items = [sessionItem(SESSION, 1, 'Start', 'user'),
    { ...sessionItem(SESSION, 2, '', 'tool_call'), payload: { ...call, sequence: 1 } }];
  const fixture = setup({ ...runningPage(), items });
  await open();
  await screen.findByText('Reading report');
  const emit = streamTo(fixture);
  const result = { ...call, phase: 'completed', isError: true, output: 'Access denied' };
  act(() => emit('session.tool_progress', 2, 1, result));
  const tool = { name: /Error: Access denied Read report/ };
  await screen.findByRole('button', tool);
  const turn = sessionTurn(SESSION, 'turn-2');
  fixture.page({ ...runningPage(), items, activeTurn: turn, lastTurn: turn });
  act(() => applyEventEffects(fixture.client, [{ type: 'write-through', writes: [
    { mode: 'session-turn-completed', key: queryKeys.sessionLive(SESSION), turnId: 'turn-1' },
  ] }]));
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.plannerRun(SESSION) }); });
  act(() => emit('session.text_delta', 1, 1, { offset: 0, delta: 'Next', turnId: turn.id }));
  await screen.findByText('Next');
  expect(screen.getAllByRole('button', tool)).toHaveLength(1);
  fixture.page({ ...runningPage(), activeTurn: turn, lastTurn: turn, items: [...items,
    { ...sessionItem(SESSION, 3, '', 'tool_result'), payload: { ...result, through: 2 } }] });
  await fixture.refresh();
  expect(screen.getAllByRole('button', tool)).toHaveLength(1);
  expect(screen.getByText('Next')).toBeTruthy();
});

it.each(['text', 'tool'])('retires an unsaved %s after the first fresh history read of an unknown turn', async kind => {
  const items = [sessionItem(SESSION, 1, 'Start', 'user'),
    { ...sessionItem(SESSION, 2, 'First'), payload: { text: 'First', sequence: 1 } }];
  const fixture = setup({ ...runningPage(), items }, 5);
  const emit = streamTo(fixture);
  const key = queryKeys.sessionLive(SESSION);
  await open();
  await screen.findByText('First');
  act(() => {
    if (kind === 'text') emit('session.text_delta', 2, 2, { offset: 0, delta: 'Partial' });
    else emit('session.tool_progress', 2, 2, { phase: 'started', name: REPORT_READ_TOOLS[0], callId: 'read' });
  });
  const preview = kind === 'text' ? 'Partial' : 'Reading report';
  await screen.findByText(preview);
  const reads = fixture.historyReads();
  const unknown = sessionTurn(SESSION, 'turn-1', 'unknown');
  fixture.page({ ...sessionPage(fixtureSession(SESSION, 'daily', { status: 'unknown' }), items, null, 'unknown'), lastTurn: unknown });
  act(() => applyEventEffects(fixture.client, [{ type: 'write-through', writes: [
    { mode: 'session-turn-completed', key, turnId: unknown.id },
  ] }]));
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.plannerRun(SESSION) }); });
  await waitFor(() => expect(fixture.client.getQueryData(key)).toBeUndefined());
  expect(fixture.historyReads() - reads).toBe(1);
  expect(historyTexts()).toEqual(['Start', 'First']);
  expect(screen.queryByText(/Reading report/)).toBeNull();
});

it.each([2, 3])('joins a late stream at event %i only when it continues the snapshot', async start => {
  const snapshot = (text: string, sequence: number) => ({ ...runningPage(), items: [],
    activity: { turnId: 'turn-1', sequence, reset: false, truncated: false, events: [],
      text, textSegments: [{ sequence: 1, offset: 0, length: text.length }] } });
  const fixture = setup(snapshot('Do', 1));
  const emit = streamTo(fixture);
  await open();
  await screen.findByText('Do');
  const tail = ' release.' + 'x'.repeat(128);
  act(() => {
    if (start === 2) emit('session.text_delta', 2, 1, { offset: 2, delta: ' NOT' });
    [...tail].forEach((delta, i) => emit('session.text_delta', i + 3, 1, { delta, offset: 6 + i }));
  });
  await waitFor(() => expect(historyTexts()).toEqual([start === 2 ? 'Do NOT' + tail : 'Do']));
  // Supply the missing event, or advance into the retained suffix after a partial join.
  fixture.page(start === 3 ? snapshot('Do NOT', 2) : snapshot('Do NOT' + tail.slice(0, 20), 22));
  await fixture.refresh();
  await screen.findByText('Do NOT' + tail);
});

it('keeps a confirmed overlap when a partial stream outgrows the event window', async () => {
  const fixture = setup({ ...runningPage(), items: [], activity: { turnId: 'turn-1', sequence: 2,
    reset: false, truncated: false, events: [], text: 'Do', textSegments: [{ sequence: 1, offset: 0, length: 2 }] } });
  const emit = streamTo(fixture);
  await open();
  await screen.findByText('Do');
  act(() => {
    emit('session.text_delta', 2, 1, { delta: 'o', offset: 1 });
    emit('session.text_delta', 3, 1, { delta: ' NOT release.', offset: 2 });
    for (let i = 4; i <= 130; i++) emit('session.text_delta', i, 1, { delta: '!', offset: 15 + i - 4 });
  });
  await screen.findByText('Do NOT release.' + '!'.repeat(127));
  act(() => emit('session.text_delta', 131, 1, { delta: ' End', offset: 142 }));
  const complete = 'Do NOT release.' + '!'.repeat(127) + ' End';
  await screen.findByText(complete);
  fixture.page({ ...runningPage(), items: [sessionItem(SESSION, 1, 'Check', 'user')],
    activity: { turnId: 'turn-1', sequence: 3, reset: false, truncated: false, events: [],
      text: 'Do NOT release.', textSegments: [{ sequence: 1, offset: 0, length: 15 }] } });
  await fixture.refresh();
  await screen.findByText('Check');
  expect(historyTexts()).toEqual(['Check', complete]);
});

it('waits for the snapshot to fill a missing range within a message', async () => {
  const snapshot = (text: string, sequence: number) => ({ ...runningPage(), items: [], activity: {
    turnId: 'turn-1', sequence, reset: false, truncated: false, events: [],
    text, textSegments: [{ sequence: 1, offset: 0, length: text.length }] } });
  const fixture = setup(snapshot('Do', 1));
  const emit = streamTo(fixture);
  await open();
  await screen.findByText('Do');
  act(() => {
    emit('session.text_delta', 1, 1, { delta: 'Do', offset: 0 });
    emit('session.text_delta', 3, 1, { delta: ' release.', offset: 6 });
    emit('session.text_delta', 4, 4, { delta: 'Finished', offset: 0 });
  });
  await screen.findByText('Finished');
  expect(historyTexts()).toEqual(['Do', 'Finished']);
  fixture.page(snapshot('Do NOT', 2));
  await fixture.refresh();
  await screen.findByText('Do NOT release.');
  expect(historyTexts()).toEqual(['Do NOT release.', 'Finished']);
});

it('shows a message when a background task was published after its segment was allocated', async () => {
  const fixture = setup({ ...runningPage(), items: [], activity: {
    turnId: 'turn-1', sequence: 1, text: '', textSegments: [], reset: false, truncated: false,
    events: [{ kind: 'session.task_progress', sequence: 1, createdAtMs: 1, payload: { task: { taskId: 'task', status: 'running' } } }],
  } });
  await open();
  await screen.findByRole('button', { name: 'Stop' });
  act(() => streamTo(fixture)('session.text_delta', 2, 1, { offset: 0, delta: 'First message' }));
  await screen.findByText('First message');
});

it('keeps text flowing past a background task update in the same turn', async () => {
  const fixture = setup({ ...runningPage(), items: [] });
  const emit = streamTo(fixture);
  await open();
  act(() => {
    emit('session.text_delta', 1, 1, { delta: 'Do', offset: 0 });
    emit('session.task_progress', 2, 1, { task: { taskId: 'task', status: 'running' } });
    emit('session.text_delta', 3, 1, { delta: ' NOT release.', offset: 2 });
  });
  await screen.findByText('Do NOT release.');
});

it('keeps ordered messages across an interleaved tool and waits out a real event gap', async () => {
  const fixture = setup({ ...runningPage(), items: [], activity: { turnId: 'turn-1', sequence: 1,
    reset: false, truncated: false, events: [], text: 'Yes', textSegments: [{ sequence: 1, offset: 0, length: 3 }] } });
  const emit = streamTo(fixture);
  await open();
  await screen.findByText('Yes');
  act(() => {
    emit('session.text_delta', 1, 1, { offset: 0, delta: 'Yes' });
    emit('session.tool_progress', 2, 2, { phase: 'started', callId: 'x', name: REPORT_READ_TOOLS[0] });
    emit('session.text_delta', 3, 3, { offset: 0, delta: 'Do' });
    emit('session.tool_progress', 4, 2, { phase: 'completed', callId: 'x', name: REPORT_READ_TOOLS[0] });
    emit('session.text_delta', 5, 3, { offset: 2, delta: ' NOT' });
    emit('session.text_delta', 5, 3, { offset: 2, delta: ' NOT' });
    for (let i = 6; i <= 137; i++) emit('session.text_delta', i, 3, { offset: i, delta: '!' });
  });
  const expected = ['Yes', 'Do NOT' + '!'.repeat(132)];
  await waitFor(() => expect(historyTexts()).toEqual(expected));
  act(() => {
    emit('session.text_delta', 139, 3, { offset: 139, delta: ' release.' });
    emit('session.text_delta', 140, 140, { offset: 0, delta: 'Finished' });
  });
  await screen.findByText('Finished');
  expect(historyTexts()).toEqual([...expected, 'Finished']);
});

it('keeps the snapshot prefix and stream suffix until a failed final history read recovers', async () => {
  const items = [sessionItem(SESSION, 1, 'Start', 'user')];
  const fixture = setup({ ...runningPage(), items, activity: { turnId: 'turn-1', sequence: 1, reset: false, truncated: false,
    text: 'First', textSegments: [{ sequence: 1, offset: 0, length: 5 }], events: [] } });
  await open();
  await screen.findByText('First');
  act(() => streamTo(fixture)('session.text_delta', 2, 1, { offset: 5, delta: ' part' }));
  await screen.findByText('First part');
  fixture.fail();
  fixture.page(sessionPage(fixtureSession(SESSION, 'daily'), items));
  const before = fixture.historyReads();
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.plannerRun(SESSION) }); });
  await waitFor(() => expect(fixture.client.getQueryState(queryKeys.conversationHistory(SESSION))?.status).toBe('error'));
  expect(historyTexts()).toEqual(['Start', 'First part']);
  expect(fixture.historyReads() - before).toBe(1);
  fixture.fail(false);
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.harnessItems(SESSION) }); });
  await waitFor(() => expect(historyTexts()).toEqual(['Start']));
  expect(fixture.client.getQueryData(queryKeys.sessionLive(SESSION))).toBeUndefined();
});

it('retires a persisted blank final segment without repeatedly loading history', async () => {
  const fixture = setup(runningPage());
  await open();
  await screen.findByText('Stored answer');
  const liveKey = queryKeys.sessionLive(SESSION);
  const reads = () => fixture.requests.filter(request => request.path.includes('limit=60')).length;
  const before = reads();
  fixture.page(sessionPage(fixtureSession(SESSION, 'daily'), [
    sessionItem(SESSION, 1, 'Start', 'user'),
    { ...sessionItem(SESSION, 2, 'First'), payload: { text: 'First', sequence: 1 } },
    { ...sessionItem(SESSION, 3, '', 'user'), payload: { content: 'Add tests', steered: true, sequence: 1 } },
    { ...sessionItem(SESSION, 4, ''), payload: { text: '\n', sequence: 2 } },
  ]));
  act(() => {
    fixture.client.setQueryData(liveKey, { sessionId: SESSION, turnId: 'turn-1', updatedAtMs: 4, completed: true,
      textSegments: [{ sequence: 1, offset: 0, text: 'First' }, { sequence: 2, offset: 0, text: '\n' }], tools: [] });
  });
  await fixture.refresh();
  await waitFor(() => expect(fixture.client.getQueryData(liveKey)).toBeUndefined());
  await waitFor(() => expect(historyTexts()).toEqual(['Start', 'First', 'Add tests']));
  expect(reads() - before).toBeLessThanOrEqual(2);
});

it('keeps both thoughts around a tool and leaves the latest one running', async () => {
  const fixture = setup({ ...runningPage(), items: [sessionItem(SESSION, 1, 'Start', 'user')] });
  await open();
  await screen.findByText('Start');
  act(() => {
    const send = streamTo(fixture);
    send('session.thinking_delta', 1, 1, { offset: 0, delta: 'Inspecting' });
    send('session.tool_progress', 2, 2, { phase: 'started', name: REPORT_READ_TOOLS[0], callId: 'x' });
    send('session.thinking_delta', 3, 3, { offset: 0, delta: 'Reviewing' });
    send('session.thinking_delta', 3, 3, { offset: 0, delta: 'Reviewing' });
  });
  const group = await screen.findByRole('group', { name: '3 tool calls' });
  fireEvent.click(group.querySelector('[aria-expanded="false"]')!);
  for (const label of ['Thought', 'Reading report', 'Thinking'])
    expect(within(group).getByText(label, { exact: true })).toBeTruthy();
  fireEvent.click(within(group).getByText('Thinking'));
  expect(within(group).getByText('Reviewing', { exact: true })).toBeTruthy();
});

it('uses the persisted tool wording and target and announces a truncated live failure', async () => {
  const name = REPORT_READ_TOOLS[0];
  setup({
    ...runningPage(),
    items: [sessionItem(SESSION, 1, 'question', 'user')],
    activity: {
      turnId: 'turn-1', sequence: 2, reset: false, text: '', truncated: false,
      events: [
        { sequence: 1, kind: 'session.tool_progress', createdAtMs: 1,
          payload: { callId: 'read', name, phase: 'started', args: { trackId: 'another-track' } } },
        { sequence: 2, kind: 'session.tool_progress', createdAtMs: 2,
          payload: { callId: 'read', name, phase: 'completed', isError: true, output: 'Access denied…', truncated: true } },
      ],
    },
  });

  await open();
  const label = await screen.findByText('Read report', { exact: true });
  const tool = label.closest<HTMLElement>('button')!;
  expect(tool.getAttribute('aria-label')).toMatch(/^(Error|Failed)/);
  expect(within(tool).queryByText('another-track', { exact: true })).not.toBeNull();
  fireEvent.click(tool);
  expect(tool.parentElement?.textContent).toContain('Access denied…');
  expect(tool.parentElement?.querySelector('[data-nc-detail]')?.textContent)
    .toBe('Error\nAccess denied…\n\nInput\n{\n  "trackId": "another-track"\n}');
});

it('updates only the stored call in the active turn when a provider reuses a call ID', async () => {
  setup({ ...runningPage(), items: [
    { ...sessionItem(SESSION, 1, '', 'tool_call'), turnId: 'previous', payload: { callId: 'x', name: 'first-tool' } },
    sessionItem(SESSION, 2, 'Try again', 'user'),
    { ...sessionItem(SESSION, 3, '', 'tool_call'), payload: { callId: 'x', name: 'second-tool', sequence: 1 } },
  ], activity: { turnId: 'turn-1', sequence: 2, reset: false, truncated: false, text: '', events: [
    { sequence: 2, kind: 'session.tool_progress', createdAtMs: 4,
      payload: { segment: 1, callId: 'x', name: 'second-tool', phase: 'completed', isError: true, output: 'Denied' } },
  ] } });
  await open();
  await screen.findByRole('button', { name: /^(Error|Failed).*second-tool$/ });
  expect(screen.getByText('first-tool', { exact: true })).toBeTruthy();
});

it('waits for missing history before applying an unsequenced live failure to an earlier call', async () => {
  const original = { ...sessionItem(SESSION, 1, '', 'tool_call', 'previous'),
    payload: { callId: 'x', name: 'earlier-tool', sequence: 1 } };
  const fixture = setup({ ...runningPage(), items: [original] });
  await open();
  await screen.findByText('earlier-tool', { exact: true });
  const newer = sessionItem(SESSION, 80, 'New request', 'user');
  const activity = { turnId: 'turn-1', sequence: 1, reset: false, truncated: false, text: '', events: [
    { sequence: 1, kind: 'session.tool_progress', createdAtMs: 81,
      payload: { callId: 'x', phase: 'completed', isError: true, output: 'Read failed' } },
  ] };
  fixture.page({ ...runningPage(), items: [newer], hasMoreBefore: true, activity });
  await fixture.refresh();
  await screen.findByText('New request');
  expect(screen.queryByRole('button', { name: /Read failed/ })).toBeNull();
  fixture.page({ ...runningPage(), items: [original, newer], activity });
  await fixture.refresh();
  await screen.findByRole('button', { name: /Read failed.*earlier-tool/ });
});

it('keeps a late completion on the only earlier open call through the next history read', async () => {
  const result = { callId: 'x', isError: true, output: 'Read failed' };
  const page = (saved: boolean) => ({ ...runningPage(), items: [
    { ...sessionItem(SESSION, 1, '', 'tool_call', 'previous'), payload: { callId: 'x', name: 'earlier-tool', sequence: 1 } },
    sessionItem(SESSION, 2, 'Help with tests', 'user'),
    ...(saved ? [
      { ...sessionItem(SESSION, 3, '', 'tool_result'), payload: result },
      { ...sessionItem(SESSION, 4, '', 'tool_call'), payload: { callId: 'x', name: 'retry', sequence: 2 } },
    ] : []),
  ], activity: { turnId: 'turn-1', sequence: 1, reset: false, truncated: false, text: '', events: [
    { sequence: 1, kind: 'session.tool_progress', createdAtMs: 3, payload: { ...result, phase: 'completed' } },
  ] } });
  const fixture = setup(page(false));
  await open();
  const label = 'Error: Read failed Called earlier-tool';
  await screen.findByRole('button', { name: label });
  fixture.page(page(true));
  await fixture.refresh();
  await screen.findByText('retry', { exact: true });
  expect(screen.getAllByRole('button', { name: /Read failed/ })).toHaveLength(1);
  expect(screen.getByRole('button', { name: label })).toBeTruthy();
});

it('does not append completed calls preceding the first persisted tool in the live stream', async () => {
  const items = [
    sessionItem(SESSION, 1, 'question', 'user'),
    { ...sessionItem(SESSION, 61, '', 'tool_call'), payload: { callId: 'persisted', name: 'stored-tool', args: {} } },
    { ...sessionItem(SESSION, 62, '', 'tool_result'), payload: { callId: 'persisted', output: 'Done' } },
  ];
  const fixture = setup({
    ...runningPage(),
    items,
    hasMoreBefore: true,
    activity: {
      turnId: 'turn-1', sequence: 5, reset: false, text: '', truncated: false,
      // The poll window sees completion order after the persisted tool's start has aged out.
      events: [
        { sequence: 4, kind: 'session.tool_progress', createdAtMs: 4,
          payload: { callId: 'newer', name: 'new-tool', phase: 'completed', output: 'Done' } },
        { sequence: 5, kind: 'session.tool_progress', createdAtMs: 5,
          payload: { callId: 'persisted', name: 'stored-tool', phase: 'completed', output: 'Done' } },
      ],
    },
  });
  const tool = (callId: string, name: string, phase = 'completed') => ({ callId, name, phase, args: {}, isError: false });
  fixture.client.setQueryData(queryKeys.sessionLive(SESSION), {
    turnId: 'turn-1', textSegments: [], updatedAtMs: 5,
    tools: [tool('older', 'paged-out-tool'), tool('pending', 'pending-tool', 'started'),
      tool('persisted', 'stored-tool'), tool('newer', 'new-tool')],
  });

  await open();
  const group = await screen.findByRole('group', { name: /tool calls$/ });
  expect(group.getAttribute('aria-label')).toBe('3 tool calls');
  fireEvent.click(group.querySelector('[aria-expanded="false"]')!);
  const tools = within(group);
  expect(tools.queryByText('stored-tool', { exact: true })).not.toBeNull();
  expect(tools.queryByText('pending-tool', { exact: true })).not.toBeNull();
  expect(tools.queryByText('new-tool', { exact: true })).not.toBeNull();
});

it('keeps a newer polled tool failure that completes before an earlier persisted tool', async () => {
  setup({
    ...runningPage(),
    items: [
      sessionItem(SESSION, 1, 'question', 'user'),
      { ...sessionItem(SESSION, 2, '', 'tool_call'), payload: { callId: 'earlier', name: 'earlier-tool', args: {} } },
      { ...sessionItem(SESSION, 4, '', 'tool_result'), payload: { callId: 'earlier', output: 'Done' } },
    ],
    activity: {
      turnId: 'turn-1', sequence: 4, reset: false, text: '', truncated: false,
      events: [
        { sequence: 3, kind: 'session.tool_progress', createdAtMs: 3,
          payload: { callId: 'newer', name: 'new-tool', phase: 'completed', isError: true, output: 'Parallel tool failed' } },
        { sequence: 4, kind: 'session.tool_progress', createdAtMs: 4,
          payload: { callId: 'earlier', name: 'earlier-tool', phase: 'completed', isError: false, output: 'Done' } },
      ],
    },
  });

  await open();
  const group = await screen.findByRole('group', { name: '2 tool calls' });
  fireEvent.click(group.querySelector('[aria-expanded="false"]')!);
  const failure = within(group).getByRole('button', { name: /^(Error|Failed).*new-tool$/ });
  fireEvent.click(failure);
  expect(group.textContent).toContain('Parallel tool failed');
});

it.each(['completed', 'interrupted', 'failed'])('keeps recorded text when the active turn settles as %s', async status => {
  const fixture = setup(runningPage());
  await open();
  await screen.findByRole('button', { name: 'Stop' });
  fixture.page(sessionPage(fixtureSession(SESSION, 'daily'), runningPage().items,
    { ...sessionTurn(SESSION), status, completedAtMs: Date.now() }));
  await fixture.refresh();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
  expect(historyTexts().slice(0, 2)).toEqual(['question', 'Stored answer']);
  if (status === 'completed') {
    const colophon = document.querySelector('[data-nc-colophon]');
    expect(colophon?.querySelector('time')?.textContent).toMatch(/^\d{2}:\d{2}$/);
  } else {
    expect(historyTexts()[2]).toContain(status === 'interrupted' ? 'Stopped' : 'Turn failed');
  }
});
it('never shows one session’s persisted replies in another', async () => {
  setup(runningPage());
  await open();
  await screen.findByText('Stored answer');
  await open('Other conversation');
  expect(screen.queryByText('Stored answer')).toBeNull();
  await open();
  await screen.findByText('Stored answer');
  expect(historyTexts()).toEqual(['question', 'Stored answer']);
});
it('keeps the last successful history visible after a history read fails', async () => {
  const fixture = setup(runningPage());
  await open();
  await screen.findByText('Stored answer');
  fixture.fail();
  await fixture.refresh();
  await waitFor(() => expect(fixture.client.getQueryState([...queryKeys.harnessItems(SESSION), 'conversation_v1'])?.status).toBe('error'));
  expect(historyTexts()).toEqual(['question', 'Stored answer']);
});
