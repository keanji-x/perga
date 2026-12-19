import '../../styles/entry.css';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { ApiTransportResponse } from '../../../../core/api/types.ts';
import { fixtureReport, fixtureTrack, fixtureSession, fixtureSnapshot } from './session-contract-fixture.ts';
import { REPORT_READ_TOOLS } from '../../../../core/keys/mcp-tools.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { historyRows, type History } from '../conversations/history.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';

const transcriptKey = (id: string) => [...queryKeys.harnessItems(id), 'conversation_v1'];
afterEach(cleanup);

it('keeps both session histories and drafts while switching and refreshes only the latest window', async () => {
  await page.viewport(1400, 900);
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  for (const id of ['daily-planner', 'second-planner']) view.items.set(id,
    Array.from({ length: 120 }, (_, index) => sessionItem(id, index + 1, `${id} reply ${index}. ${'Reading evidence. '.repeat(20)}`)));
  const open = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const loaded = (id: string) => historyRows(view.client.getQueryData<History>(transcriptKey(id))).length;
  await open('Conversation Daily Planner conversation');
  await expect.poll(() => loaded('daily-planner')).toBe(60);
  await page.getByRole('combobox', { name: 'Message' }).fill('Draft A');
  await commands.wheelScroll('[data-nc-drawer-scroll]', -100000);
  await commands.wheelScroll('[data-nc-drawer-scroll]', -100000);
  await expect.poll(() => loaded('daily-planner')).toBe(120);
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await open('Conversation Other conversation');
  await expect.poll(() => loaded('second-planner')).toBe(60);
  await page.getByRole('combobox', { name: 'Message' }).fill('Draft B');
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  const before = view.requests.length;
  view.items.get('daily-planner')!.push(sessionItem('daily-planner', 121, 'Fresh reply after returning.'));
  await open('Conversation Daily Planner conversation');
  await expect.element(page.getByRole('combobox', { name: 'Message' })).toHaveTextContent('Draft A');
  await expect.element(page.getByText('Fresh reply after returning.', { exact: true })).toBeInTheDocument();
  await expect.poll(() => loaded('daily-planner')).toBe(121);
  expect(view.requests.slice(before).filter(request => request.path.includes('beforeId='))).toHaveLength(0);
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await open('Conversation Other conversation');
  await expect.element(page.getByRole('combobox', { name: 'Message' })).toHaveTextContent('Draft B');
});

it('switches directly from the desktop drawer to a spawned child conversation', async () => {
  await page.viewport(1400, 900);
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  view.sessions.push(
    fixtureSession('spawned-review', 'daily', { title: 'Spawned review', parentSessionId: 'daily-planner', spawnDepth: 1 }),
    fixtureSession('spawned-detail', 'daily', { title: 'Spawned detail', parentSessionId: 'spawned-review', spawnDepth: 2 }),
  );
  view.items.set('spawned-review', [sessionItem('spawned-review', 1, 'Direct child transcript.')]);

  await page.getByRole('button', { name: 'Conversation Daily Planner conversation', exact: true }).click();
  const parent = page.getByRole('complementary', { name: 'Daily Planner conversation', exact: true });
  await parent.getByRole('button', { name: 'Session actions', exact: true }).click();
  const children = await page.getByRole('menuitem', { name: 'Child conversations', exact: true }).findElement();
  (children as HTMLElement).focus();
  await userEvent.keyboard('{ArrowRight}');

  const child = page.getByRole('menuitem', { name: 'Spawned review', exact: true });
  await expect.element(child).toBeVisible();
  expect(page.getByRole('menuitem', { name: 'Spawned detail', exact: true }).query()).toBeNull();
  expect(page.getByRole('menuitem', { name: 'Other conversation', exact: true }).query()).toBeNull();
  await child.click();
  const drawer = page.getByRole('complementary', { name: 'Spawned review', exact: true });
  await expect.element(drawer.getByText('Direct child transcript.', { exact: true })).toBeVisible();
});

it('reopens an empty conversation with cached history without mounting a loading label', async () => {
  await page.viewport(1400, 900);
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const drawer = page.getByRole('complementary', { name: 'Other conversation', exact: true });
  const open = () => page.getByRole('button', { name: 'Conversation Other conversation', exact: true }).click();
  const thread = () => drawer.query()?.querySelector('[data-nc-thread]') ?? null;
  await open();
  await expect.poll(thread).not.toBeNull();
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.poll(() => drawer.query()).toBeNull();
  expect(view.client.getQueryState(transcriptKey('second-planner'))?.status).toBe('success');

  const loading = page.getByText('Loading conversation…', { exact: true });
  let sawLoading = false;
  const observer = new MutationObserver(() => { sawLoading ||= loading.query() !== null; });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    await open();
    await expect.element(drawer).toBeVisible();
    await expect.poll(thread).not.toBeNull();
    expect(sawLoading).toBe(false);
  } finally { observer.disconnect(); }
});

it('cancels a closing v1 items read and rejects its late body before fetching fresh history', async () => {
  await page.viewport(1400, 900);
  let release: ((response: ApiTransportResponse) => void) | undefined;
  const held = new Promise<ApiTransportResponse>(resolve => { release = resolve; });
  let reads = 0;
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    if (request.path.includes('/sessions/second-planner/items?') && !request.path.includes('limit=1') && ++reads === 1) return held;
    return undefined;
  } });
  view.items.set('second-planner', [sessionItem('second-planner', 1, 'Fresh history.')]);
  try {
    await page.getByRole('button', { name: 'Conversation Other conversation', exact: true }).click();
    const loading = await page.getByText('Loading conversation…', { exact: true }).findElement();
    await expect.poll(() => getComputedStyle(loading).opacity).toBe('1');
    await expect.poll(() => reads).toBe(1);
    const first = view.requests.find(request => request.path.includes('/sessions/second-planner/items?') && !request.path.includes('limit=1'))!;
    await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
    expect(first.signal?.aborted).toBe(true);
    await act(async () => {
      release?.(sessionReply(sessionPage(view.sessions[1], [sessionItem('second-planner', 1, 'Obsolete late history.')])));
      await held;
    });
    expect(view.client.getQueryData(transcriptKey('second-planner'))).toBeUndefined();
    await page.getByRole('button', { name: 'Conversation Other conversation', exact: true }).click();
    await expect.element(page.getByText('Fresh history.', { exact: true })).toBeVisible();
    expect(page.getByText('Obsolete late history.', { exact: true }).elements()).toHaveLength(0);
    expect(reads).toBe(2);
  } finally { release?.(sessionReply(sessionPage(view.sessions[1]))); }
});

it('retains expanded Track A → B → A histories without requesting earlier pages on layout', async () => {
  await page.viewport(1400, 900);
  const project = fixtureTrack('project', { areaId: 'project-area', title: 'Project evidence', leadSessionId: 'project-planner' });
  const projectSession = fixtureSession('project-planner', 'project', { isLead: true, title: 'Project conversation' });
  const projectItems = Array.from({ length: 120 }, (_, index) => sessionItem(projectSession.id, index + 1, `Project reply ${index}.`));
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(project, [projectSession], fixtureReport('# Project notes')));
    if (request.path === '/api/v1/tracks/project/sessions') return sessionReply([projectSession]);
    if (request.path.includes('/sessions/project-planner/items?')) return sessionReply(sessionPage(projectSession, projectItems));
    return undefined;
  } });
  view.items.set('daily-planner', Array.from({ length: 120 }, (_, index) => sessionItem('daily-planner', index + 1, `Daily reply ${index}.`)));
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText('Daily reply 119.', { exact: true })).toBeVisible();
  const navigate = async (trackId: string) => {
    await act(async () => { await view.router.navigate({ to: '/track/$trackId', params: { trackId }, search: { panel: 'conversations' } }); });
  };
  await navigate('project');
  await page.getByRole('button', { name: /Conversation Project conversation/ }).click();
  await expect.element(page.getByText('Project reply 119.', { exact: true })).toBeVisible();
  await navigate('daily');
  await expect.element(page.getByRole('complementary', { name: 'Daily Planner conversation', exact: true })).toBeVisible();
  await expect.element(page.getByText('Daily reply 119.', { exact: true })).toBeVisible();
  await navigate('project');
  await expect.element(page.getByRole('complementary', { name: 'Project conversation', exact: true })).toBeVisible();
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))); });
  expect(view.requests.filter(request => request.path.includes('beforeId='))).toHaveLength(0);
  expect(historyRows(view.client.getQueryData<History>(transcriptKey('daily-planner')))).toHaveLength(60);
  expect(historyRows(view.client.getQueryData<History>(transcriptKey('project-planner')))).toHaveLength(60);
});

it.each(['turn-1', 'turn-2'])('waits for a missing page before assigning a retry failure in %s', async turn => {
  await page.viewport(1360, 760);
  const id = 'daily-planner';
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const sameTurn = turn === 'turn-1';
  const retrySequence = sameTurn ? 4 : 1;
  const call = (row: number, turnId: string, target: string, sequence: number) => ({
    ...sessionItem(id, row, '', 'tool_call', turnId),
    payload: { callId: 'read', name: REPORT_READ_TOOLS[0], args: { trackId: target }, sequence },
  });
  const original = [sessionItem(id, 1, 'Review the release notes', 'user'), call(2, 'turn-1', 'Original', 1)];
  view.items.set(id, original);
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  const first = page.getByRole('button', { name: /Original/ });
  await expect.element(first).toBeVisible();
  view.items.set(id, [
    ...original,
    ...(sameTurn ? [{ ...sessionItem(id, 3, '', 'tool_result', turn), payload: { callId: 'read', isError: false, through: 2 } }] : []),
    sessionItem(id, 4, 'Try the updated copy', sameTurn ? 'assistant_text' : 'user', turn),
    call(8, turn, 'Retry', retrySequence),
    ...Array.from({ length: 58 }, (_, i) => ({ ...sessionItem(id, i + 10, '', 'tool_result', turn),
      payload: { callId: 'other-' + i, through: retrySequence } })),
    { ...sessionItem(id, 70, '', 'tool_result', turn), payload: { callId: 'read', isError: true, output: 'Access denied', through: retrySequence } },
    sessionItem(id, 72, 'The retry failed.', 'assistant_text', turn),
  ]);
  await view.client.invalidateQueries({ queryKey: transcriptKey(id) });
  await expect.element(page.getByText('The retry failed.')).toBeVisible();
  await first.click();
  const drawer = document.querySelector<HTMLElement>('[data-nc-drawer]')!;
  await document.fonts.ready;
  await page.screenshot({ element: drawer, path: `../../../../test-results/tool-gap-${turn}.png` });
  await expect.element(first).toHaveAccessibleName(/Completion unconfirmed.*Original/);
  await commands.wheelScroll('[data-nc-drawer-scroll]', -100000);
  await expect.element(page.getByRole('button', { name: /Access denied.*Retry/ })).toBeVisible();
  await expect.element(first).toHaveAccessibleName(sameTurn ? /Completed.*Original/ : /Completion unconfirmed.*Original/);
});
