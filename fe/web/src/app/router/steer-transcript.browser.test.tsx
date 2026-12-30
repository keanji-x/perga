import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { REPORT_READ_TOOLS } from '../../../../core/keys/mcp-tools.ts';
import { decodeEventFrame } from '../../../../core/events/protocol.ts';
import { initialEventState, reduceEventFrame } from '../../../../core/events/reducer.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply, sessionTurn } from './conversation-session-data.ts';

afterEach(cleanup);

it.each([1360, 390])('keeps progress above Send now through a late result and history refresh (%ipx)', async width => {
  await page.viewport(width, width < 600 ? 1090 : 760);
  const id = 'daily-planner';
  const initial = 'Check the release checklist.';
  const progress = 'The build passed. I’m checking the release notes.';
  const followup = [
    'Please include the test plan in your review.',
    'Use the following checks for the preview build.',
    'Open the preview in a new tab.',
    'Check the navigation links.',
    'Verify the empty state.',
    'Try a slow connection.',
    'Check keyboard focus after saving.',
    'Refresh and verify the saved settings.',
    'Include both desktop and mobile results.',
    'Keep the release paused until I confirm.',
  ].join('\n');
  const answer = 'I’ll check both layouts and wait for your approval before publishing.';
  const turn = sessionTurn(id);
  let sent = false;
  let settled = false;
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations',
    identity: { sessionId: 'local', userId: 'local-owner', username: 'owner', displayName: 'Owner',
      role: 'owner', mode: 'owner', expiresAtMs: Date.now() + 60_000 },
    reply: request => {
      if (request.method === 'POST' && request.path === `/api/v1/sessions/${id}/messages`) {
        expect(request.body).toEqual({ mode: 'steer', messageId: 'extra', turnId: turn.id });
        sent = true;
        return sessionReply({ sessionId: id, messageId: 'extra', turnId: turn.id, delivery: 'delivered', replay: false });
      }
      if (!request.path.startsWith(`/api/v1/sessions/${id}/items?`)) return undefined;
      const status: 'completed' | 'processing' = settled ? 'completed' : 'processing';
      const items = [
        { ...sessionItem(id, 1, initial, 'user'), messageStatus: status },
        { ...sessionItem(id, 2, progress), payload: { text: progress, sequence: 1 } },
        { ...sessionItem(id, 3, '', 'tool_call'), payload: { name: REPORT_READ_TOOLS[0], callId: 'read', args: { trackId: 'Release notes' }, sequence: 2 } },
        ...(sent ? [{ ...sessionItem(id, 4, followup, 'user'), payload: { inputId: 'extra', steered: true, sequence: 2, content: followup }, messageStatus: status },
          { ...sessionItem(id, 5, '', 'tool_result'), payload: { callId: 'read', output: 'Release notes' } }] : []),
        ...(settled ? [{ ...sessionItem(id, 6, answer), payload: { text: answer, sequence: 4 } }] : []),
      ].map(item => ({ ...item, createdAtMs: turn.startedAtMs! + item.id }));
      return sessionReply({ ...sessionPage(view.sessions[0], items, settled ? null : turn),
        canSteer: true, queueHandoffIds: sent ? ['extra'] : [],
        queuedMessages: sent ? [] : [{ id: 'extra', text: followup, queuedAtMs: 4, state: 'waiting' }],
        activity: settled ? null : { turnId: turn.id, sequence: sent ? 4 : 2, reset: false, truncated: false, events: [],
          text: sent ? progress + answer : progress,
          textSegments: [{ sequence: 1, offset: 0, length: progress.length }, ...(sent ? [{ sequence: 4, offset: 0, length: answer.length }] : [])] },
      });
    },
  });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText(progress, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Send now', exact: true }).click();
  await expect.element(page.getByText(answer, { exact: true })).toBeVisible();
  const thread = document.querySelector<HTMLElement>('[data-nc-thread]')!;
  const messages = () => [...thread.querySelectorAll('[data-nc-turn]')].map(row => row.textContent);
  const order = [initial, expect.stringContaining(progress), expect.stringMatching(/Please include.*until I confirm\./s),
    expect.stringContaining(answer)];
  expect(messages()).toEqual(order);
  expect(thread.textContent).not.toContain('Verify the empty state');
  expect(thread.textContent).not.toContain('Processing');
  expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth + 1);
  expect(thread.textContent.indexOf('Read report')).toBeGreaterThan(thread.textContent.indexOf(progress));
  expect(thread.textContent.indexOf('Read report')).toBeLessThan(thread.textContent.indexOf('Steer'));
  await document.fonts.ready;
  await page.screenshot({ element: thread.closest('[data-nc-drawer]') ?? thread, path: `../../../../test-results/steer-${width}.png` });
  await page.getByRole('button', { name: 'Show full message' }).click();
  expect(messages()[2]).toContain(followup);
  await page.getByRole('button', { name: 'Show less' }).click();
  settled = true;
  await view.client.invalidateQueries({ queryKey: queryKeys.plannerRun(id) });
  await view.client.invalidateQueries({ queryKey: queryKeys.harnessItems(id) });
  await expect.poll(messages).toEqual(order);
  expect(view.requests.filter(request => request.method === 'POST' && request.path.endsWith('/messages'))).toHaveLength(1);
});

it.each([
  [1360, 'queue'], [390, 'queue'], [1360, 'transcript'], [390, 'transcript'],
] as const)('opens the peer author at %i px from the %s', async (width, source) => {
  await page.viewport(width, 760);
  const id = 'daily-planner';
  const sender = fixtureSession('sender', 'other', { title: 'Lead', isLead: true });
  const track = fixtureTrack('other', { title: 'Release', leadSessionId: sender.id });
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: ({ path }) => {
    if (path === '/api/v1/tracks/other') return sessionReply(fixtureSnapshot(track, [sender]));
    if (path.startsWith('/api/v1/sessions/sender/items?')) {
      return sessionReply(sessionPage(sender, [sessionItem(sender.id, 1, 'Release checks passed.')]));
    }
    if (!path.startsWith(`/api/v1/sessions/${id}/items?`)) return undefined;
    if (source === 'transcript') return sessionReply(sessionPage(view.sessions[0], [
      { ...sessionItem(id, 1, '', 'user'), payload: { content: 'Review the build', authorSessionId: sender.id,
        authorTrackId: track.id, authorTrackTitle: track.title, authorIsLead: true, authorSessionTitle: 'Lead' } },
    ]));
    return sessionReply({ ...sessionPage(view.sessions[0], [], sessionTurn(id)),
      queuedMessages: [{ id: 'peer', text: 'Review the build', queuedAtMs: 4, state: 'waiting',
        author: { sessionId: sender.id, trackId: track.id, trackTitle: track.title, isLead: true } }] });
  } });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  const area = source === 'queue' ? page.getByRole('region', { name: 'Queued messages' }) : page;
  await expect.element(area.getByText('Review the build')).toBeVisible();
  if (source === 'queue') await expect.element(area.getByText('Queued', { exact: true })).toBeVisible();
  await area.getByRole('button', { name: 'From Track "Release" · Primary', exact: true }).click();
  await expect.element(page.getByText('Release checks passed.')).toBeVisible();
});

it('keeps the same tool failure above a steer from a WebSocket completion through history refresh', async () => {
  await page.viewport(1360, 760);
  const id = 'daily-planner';
  const turn = sessionTurn(id);
  const call = { callId: 'read', name: REPORT_READ_TOOLS[0] };
  const result = { callId: 'read', output: 'Access denied', isError: true };
  let release!: () => void;
  const history = new Promise<void>(resolve => { release = resolve; });
  let settled = false;
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: async request => {
    if (!request.path.startsWith(`/api/v1/sessions/${id}/items?`)) return undefined;
    if (settled && request.path.includes('limit=60')) await history;
    return sessionReply(sessionPage(view.sessions[0], [
      sessionItem(id, 1, 'Review', 'user'),
      { ...sessionItem(id, 2, '', 'tool_call'), payload: { ...call, args: { trackId: 'Release notes' }, sequence: 1 } },
      { ...sessionItem(id, 3, '', 'user'), payload: { content: 'Check tests', steered: true, sequence: 1 } },
      ...(settled ? [{ ...sessionItem(id, 4, '', 'tool_result'), payload: { ...result, through: 2 } }] : []),
    ], settled ? null : turn));
  } });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByRole('button', { name: /Reading report.*Release notes/ })).toBeVisible();
  const frame = decodeEventFrame({ kind: 'session.tool_progress', eventId: null, trackId: 'daily', createdAtMs: 4,
    payload: { sessionId: id, turnId: turn.id, phase: 'completed', segment: 1, ...call, ...result } });
  if (frame.status !== 'ready') throw new Error('Expected tool completion');
  applyEventEffects(view.client, reduceEventFrame(initialEventState(3, 42), frame.frame).effects);
  const tool = page.getByRole('button', { name: /^(Error|Failed).*Read report Release notes$/ });
  await tool.click();
  expect(tool.element().getAttribute('aria-label')).toBe('Error: Access denied Read report Release notes');
  const detail = () => document.querySelector('[data-nc-detail]')?.textContent;
  const expected = 'Error\nAccess denied\n\nInput\n{\n  "trackId": "Release notes"\n}';
  await expect.poll(detail).toBe(expected);
  settled = true;
  const key = queryKeys.sessionLive(id);
  applyEventEffects(view.client, [{ type: 'write-through', writes: [{ key, mode: 'session-turn-completed', turnId: turn.id }] }]);
  await view.client.invalidateQueries({ queryKey: queryKeys.plannerRun(id) });
  await expect.element(page.getByRole('button', { name: 'Stop', exact: true })).not.toBeInTheDocument();
  await document.fonts.ready;
  const thread = document.querySelector<HTMLElement>('[data-nc-thread]')!;
  await page.screenshot({ element: thread.closest('[data-nc-drawer]') ?? thread, path: '../../../../test-results/chat-settle.png' });
  await expect.element(tool).toBeVisible();
  expect(detail()).toBe(expected);
  release();
  await view.client.invalidateQueries({ queryKey: queryKeys.harnessItems(id) });
  await expect.poll(() => view.client.getQueryData(key)).toBeUndefined();
  await expect.element(tool).toBeVisible();
  await expect.poll(detail).toBe(expected);
  const entries = [...document.querySelectorAll('[data-nc-thread] [data-nc-entry]')].map(row => row.textContent);
  expect(entries).toEqual([expect.stringContaining('Review'), expect.stringContaining('Read report'), expect.stringContaining('Check tests')]);
});

it('advances a clipped reply when polling returns a window of the same length', async () => {
  await page.viewport(1360, 760);
  const id = 'daily-planner';
  const turn = sessionTurn(id);
  const first = 'The release review is still running.';
  const final = 'The build failed. Keep the current version until the check passes.';
  let complete = false;
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    if (!request.path.startsWith(`/api/v1/sessions/${id}/items?`)) return undefined;
    const text = '\n'.repeat(65536) + first + (complete ? '\n\n' + final : '');
    return sessionReply({ ...sessionPage(view.sessions[0], [sessionItem(id, 1, 'Can we release?', 'user')], turn),
      activity: { turnId: turn.id, sequence: complete ? 258 : 257, truncated: true, reset: false, events: [],
        text: text.slice(-65536), textSegments: [{ sequence: 1, length: 65536, offset: text.length - 65536 }] } });
  } });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText(first, { exact: false })).toBeVisible();
  complete = true;
  await expect.element(page.getByText(final, { exact: false })).toBeVisible();
  await document.fonts.ready;
  await page.screenshot({ element: document.querySelector<HTMLElement>('[data-nc-drawer]')!, path: '../../../../test-results/poll-window.png' });
});

it.each([128, 129])('keeps the first of %i text deltas while final history is unavailable', async count => {
  await page.viewport(1360, 760);
  const id = 'daily-planner';
  const turn = sessionTurn(id);
  const prefix = 'Do';
  const note = ' The final check failed. Keep the current version until the build and release notes have been reviewed by the engineer on call.';
  const suffix = [' NOT', ' release.', ...note.slice(0, count - 3), note.slice(count - 3)];
  let settled = false;
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    if (!request.path.startsWith(`/api/v1/sessions/${id}/items?`)) return undefined;
    if (settled && request.path.includes('limit=60')) return { status: 503, statusText: 'Unavailable', body: null };
    return sessionReply({ ...sessionPage(view.sessions[0], [sessionItem(id, 1, 'Can we release?', 'user')], settled ? null : turn),
      activity: settled ? null : { turnId: turn.id, sequence: 1, reset: false, truncated: false, events: [],
        text: prefix, textSegments: [{ sequence: 1, offset: 0, length: prefix.length }] } });
  } });
  let offset = 0;
  const emit = (delta: string, sequence: number) => {
    const frame = decodeEventFrame({ kind: 'session.text_delta', eventId: null, trackId: 'daily', createdAtMs: sequence,
      payload: { sessionId: id, turnId: turn.id, sequence, segment: 1, delta, offset } });
    offset += delta.length;
    if (frame.status !== 'ready') throw new Error('Expected text delta');
    applyEventEffects(view.client, reduceEventFrame(initialEventState(3, 42), frame.frame).effects);
  };
  emit(prefix, 1);
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText(prefix, { exact: true })).toBeVisible();
  expect(suffix).toHaveLength(count);
  suffix.forEach((part, i) => emit(part, i + 2));
  const reply = () => [...document.querySelectorAll('[data-nc-thread] [data-nc-turn]')].at(-1)?.textContent;
  await expect.element(page.getByText(/The final check failed/)).toBeVisible();
  const running = reply();
  settled = true;
  const key = queryKeys.sessionLive(id);
  applyEventEffects(view.client, [{ type: 'write-through', writes: [{ key, mode: 'session-turn-completed', turnId: turn.id }] }]);
  await view.client.invalidateQueries({ queryKey: queryKeys.plannerRun(id) });
  await expect.poll(() => view.client.getQueryState(queryKeys.conversationHistory(id))?.status).toBe('error');
  await expect.element(page.getByRole('button', { name: 'Stop', exact: true })).not.toBeInTheDocument();
  if (count === 129) {
    await document.fonts.ready;
    await page.screenshot({ element: document.querySelector<HTMLElement>('[data-nc-drawer]')!, path: '../../../../test-results/long-reply.png' });
  }
  const expected = (prefix + suffix.join('')).trimEnd();
  expect(running).toBe(expected);
  expect(reply()).toBe(expected);
});
