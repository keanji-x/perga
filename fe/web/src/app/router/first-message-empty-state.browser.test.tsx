import '../../styles/entry.css';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ApiRequest } from '../../../../core/api/types.ts';
import type { AgentSessionDto } from '../../../../core/api/perga-v1.ts';
import emptyStyles from '../../ui/empty-state/empty-state.module.css';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionInput, sessionItem, sessionPage, sessionReply, sessionTurn } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { FIRST_MESSAGE, renderFirstMessageFixture } from './tests/first-message-continuity-fixture.tsx';

const message = 'Keep this first message visible.';
const centeredFooter = '[data-nc-centered-footer]';
const composer = () => page.getByRole('combobox', { name: 'Message', exact: true });
const sentText = (text: string) => page.getByRole('paragraph').filter({ hasText: text });
const messageCopies = (text: string) => [...document.querySelectorAll('[data-nc-turn]')].filter(node => node.textContent === text);

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

function watchConversation(text: string, startWhen?: () => boolean) {
  let started = false;
  let sawCard = false;
  let sawLoading = false;
  let recentered = false;
  const counts = new Set<number>();
  const sample = () => {
    sawCard ||= Array.from(document.querySelectorAll('[data-nc-drawer-scroll] h3')).some(
      heading => heading.parentElement?.parentElement?.classList.contains(emptyStyles.center),
    );
    const count = messageCopies(text).filter(node => node.checkVisibility({ visibilityProperty: true })).length;
    started ||= count > 0 || startWhen?.() === true;
    if (started) {
      recentered ||= document.querySelector(centeredFooter) !== null;
      counts.add(count);
    }
  };
  const observer = new MutationObserver(sample);
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'data-nc-centered-footer'] });
  const startAnimation = (event: AnimationEvent) => {
    if (event.target instanceof Element && event.target.matches('[role="status"]')
      && event.target.textContent === 'Loading conversation…') sawLoading = true;
  };
  document.addEventListener('animationstart', startAnimation);
  sample();
  return { counts, sawCard: () => sawCard, sawLoading: () => sawLoading, recentered: () => recentered, stop: () => {
    observer.disconnect();
    document.removeEventListener('animationstart', startAnimation);
  } };
}

async function expectBottomComposer() {
  const field = composer();
  await expect.element(field).toBeVisible();
  await expect.poll(() => {
    const group = field.element().closest('[aria-label="Message composer"]')!;
    const frame = group.closest('[data-nc-drawer], [data-nc-embedded-reading]')!;
    const gap = frame.getBoundingClientRect().bottom - group.getBoundingClientRect().bottom;
    return gap >= -1 && gap < 48;
  }).toBe(true);
}

async function frames() {
  // Thread admission takes two animation frames, then commits in a transition.
  for (let index = 0; index < 4; index++) await act(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
}

function hold() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it.each([
  { initial: '/', hasItems: false },
  { initial: '/track/daily', hasItems: false },
  { initial: '/track/daily', hasItems: true },
])('positions the cold composer on $initial from the first paint (has items: $hasItems)', async ({ initial, hasItems }) => {
  await page.viewport(1400, 900);
  const history = hold();
  const session = fixtureSession('daily-planner', 'daily', { isLead: true, hasItems });
  const snapshot = fixtureSnapshot(fixtureTrack('daily', { leadSessionId: session.id }), [session]);
  const items = hasItems ? [sessionItem(session.id, 1, 'Existing message', 'user')] : [];
  const positions = new Set<boolean>();
  function sample() {
    const host = document.querySelector('[data-nc-embedded-reading]:not([hidden])');
    const field = host?.querySelector('[aria-label="Message composer"] [contenteditable]');
    if (host !== null && field?.checkVisibility()) positions.add(host.matches(centeredFooter));
    frame = requestAnimationFrame(sample);
  }
  let frame = requestAnimationFrame(sample);
  const { client } = renderDailyFixture({ initial, reportBody: '', reply: async ({ path }) => {
    if (path === '/api/v1/tracks/daily') return sessionReply(snapshot);
    if (path === '/api/v1/tracks/daily/sessions') return sessionReply([session]);
    if (path.startsWith(`/api/v1/sessions/${session.id}/items?`)) {
      if (new URL(path, 'http://fixture').searchParams.get('limit') === '60') await history.promise;
      return sessionReply(sessionPage(session, items));
    }
  } });
  const historyStatus = () => client.getQueryState(queryKeys.conversationHistory(session.id))?.status;
  try {
    await expect.poll(() => [...positions]).toEqual([!hasItems]);
    expect(historyStatus()).toBe('pending');
    if (hasItems) await expectBottomComposer();
    history.release();
    await expect.poll(historyStatus).toBe('success');
    await frames();
    expect([...positions]).toEqual([!hasItems]);
  } finally {
    cancelAnimationFrame(frame); history.release(); cleanup(); client.clear();
  }
});

it.each(['history', 'run'] as const)('keeps typed text while sending waits for both cold reads (%s arrives first)', async first => {
  await page.viewport(1400, 900);
  const history = hold();
  const run = hold();
  const session = fixtureSession('daily-planner', 'daily', { isLead: true });
  const { client, requests } = renderDailyFixture({ initial: '/track/daily', reportBody: '', reply: async ({ path, method }) => {
    const url = new URL(path, 'http://fixture');
    if (url.pathname === `/api/v1/sessions/${session.id}/items`) {
      await (url.searchParams.get('limit') === '1' ? run.promise : history.promise);
      return sessionReply(sessionPage(session));
    }
    if (method === 'POST' && url.pathname === `/api/v1/sessions/${session.id}/messages`) {
      return sessionReply(sessionInput(session.id, 'cold-input'));
    }
  } });
  const send = page.getByRole('button', { name: 'Send', exact: true });
  const posts = () => requests.filter(({ method }) => method === 'POST');
  try {
    await expect.element(composer()).toHaveAttribute('contenteditable', 'true');
    await composer().click();
    await userEvent.keyboard(message);
    await expect.element(composer()).toHaveTextContent(message);
    await expect.element(send).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(posts()).toHaveLength(0);
    if (first === 'history') history.release();
    else run.release();
    const firstQuery = first === 'history' ? queryKeys.conversationHistory(session.id) : queryKeys.conversationRun(session.id);
    await expect.poll(() => client.getQueryState(firstQuery)?.status).toBe('success');
    await frames();
    await expect.element(composer()).toHaveTextContent(message);
    await expect.element(send).toBeDisabled();
    history.release();
    run.release();
    await expect.element(send).toBeEnabled();
    await send.click();
    await expect.element(sentText(message)).toBeVisible();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toMatchObject({ content: message });
  } finally { history.release(); run.release(); cleanup(); client.clear(); }
});

it('can stop a running turn while cold history still blocks sending', async () => {
  await page.viewport(1400, 900);
  const history = hold();
  const session = fixtureSession('daily-planner', 'daily', { isLead: true, status: 'running', hasItems: true });
  const turn = sessionTurn(session.id);
  const { client, requests } = renderDailyFixture({ initial: '/track/daily', reportBody: '', reply: async ({ path }) => {
    if (path === `/api/v1/sessions/${session.id}/control`) return sessionReply(session);
    if (!path.startsWith(`/api/v1/sessions/${session.id}/items?`)) return;
    if (new URL(path, 'http://fixture').searchParams.get('limit') === '60') await history.promise;
    return sessionReply(sessionPage(session, [], turn));
  } });
  const posts = () => requests.filter(({ method }) => method === 'POST');
  try {
    await expect.poll(() => client.getQueryState(queryKeys.conversationRun(session.id))?.status).toBe('success');
    expect(client.getQueryState(queryKeys.conversationHistory(session.id))?.status).toBe('pending');
    const stop = page.getByRole('button', { name: 'Stop', exact: true });
    await expect.element(stop).toBeEnabled();
    await composer().fill(message);
    await userEvent.keyboard('{Enter}');
    await expect.element(composer()).toHaveTextContent(message);
    await expect.element(page.getByRole('button', { name: 'Queue message', exact: true })).not.toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    await stop.click();
    await expect.poll(posts).toMatchObject([{
      path: `/api/v1/sessions/${session.id}/control`, body: { action: 'stop', turnId: turn.id },
    }]);
  } finally { history.release(); cleanup(); client.clear(); }
});

it.each(['closed Track', 'archived conversation'] as const)('keeps a cold %s read-only while run is pending', async reason => {
  await page.viewport(1400, 900);
  const run = hold();
  const closed = reason === 'closed Track';
  const track = fixtureTrack('daily', { closedAtMs: closed ? 3 : null });
  const session = fixtureSession('reader', track.id, { title: 'Saved conversation', archivedAtMs: closed ? null : 3 });
  const snapshot = fixtureSnapshot(track, [session], fixtureReport('# Saved report'));
  const { client } = renderDailyFixture({ initial: '/track/daily?panel=conversations', reply: async ({ path }) => {
    if (path === '/api/v1/tracks/daily') return sessionReply(snapshot);
    if (path === '/api/v1/tracks/daily/sessions') return sessionReply([session]);
    if (!path.startsWith(`/api/v1/sessions/${session.id}/items?`)) return;
    if (new URL(path, 'http://fixture').searchParams.get('limit') === '1') await run.promise;
    return sessionReply({ ...sessionPage(session), readonlyReason: closed ? 'track_closed' : 'archived' });
  } });
  try {
    if (!closed) await page.getByRole('button', { name: 'Archived conversations', exact: true }).click();
    await page.getByRole('button', { name: 'Conversation Saved conversation', exact: true }).click();
    await expect.element(page.getByRole('complementary', { name: 'Saved conversation', exact: true })).toBeVisible();
    expect(client.getQueryState(queryKeys.conversationRun(session.id))?.status).toBe('pending');
    await frames();
    await expect.element(composer()).not.toBeInTheDocument();
  } finally { run.release(); cleanup(); client.clear(); }
});

function holdSend(session: AgentSessionDto, { withTurn = true } = {}) {
  const ack = hold();
  const refetch = hold();
  const item = sessionItem(session.id, 1, message, 'user');
  const receipt = sessionInput(session.id, `input-${item.id}`);
  let accepted = false;
  let historyRefetches = 0;
  const reply = async ({ method, path }: ApiRequest) => {
    const url = new URL(path, 'http://fixture');
    if (method === 'POST' && url.pathname === `/api/v1/sessions/${session.id}/messages`) {
      await ack.promise;
      accepted = true;
      return sessionReply({ ...receipt, turnId: withTurn ? receipt.turnId : undefined });
    }
    const limit = url.searchParams.get('limit');
    if (url.pathname !== `/api/v1/sessions/${session.id}/items` || (limit !== '1' && limit !== '60')) return undefined;
    if (accepted) {
      if (limit === '60') historyRefetches++;
      await refetch.promise;
      const reply = sessionItem(session.id, item.id + 1, 'History has caught up.');
      return sessionReply(sessionPage(session, limit === '60' ? [item, reply] : [reply]));
    }
    return sessionReply(sessionPage(session));
  };
  return { reply, ack, refetch, historyRefetches: () => historyRefetches };
}

async function expectAcceptedMessage(send: ReturnType<typeof holdSend>, docked: boolean) {
  await expect.element(sentText(message)).toBeVisible();
  send.ack.release();
  await expect.poll(send.historyRefetches).toBeGreaterThan(0);
  await frames();
  await expect.element(sentText(message)).toBeVisible();
  expect(messageCopies(message)).toHaveLength(1);
  if (docked) await expectBottomComposer();
  send.refetch.release();
  await expect.element(sentText('History has caught up.')).toBeVisible();
  expect(messageCopies(message)).toHaveLength(1);
  if (docked) await expectBottomComposer();
}

function expectContinuousMessage(observed: ReturnType<typeof watchConversation>) {
  expect(observed.sawCard(), 'centered conversation card appeared').toBe(false);
  expect(observed.recentered(), 'composer recentered after send').toBe(false);
  expect([...observed.counts], 'visible message count through handoff').toEqual([1]);
}

it.each([
  { initial: '/', withTurn: true }, { initial: '/', withTurn: false }, { initial: '/track/daily', withTurn: true },
])('keeps the first text visible on $initial while history is delayed (turn ID: $withTurn)', async ({ initial, withTurn }) => {
  await page.viewport(1400, 900);
  const send = holdSend(fixtureSession('daily-planner', 'daily', { title: 'Daily Planner conversation', isLead: true }), { withTurn });
  const { client } = renderDailyFixture({ initial, reportBody: '', reply: send.reply });
  const observed = watchConversation(message);
  try {
    if (initial === '/') {
      await expect.element(page.getByRole('heading', { name: 'What would you like to move forward today?', exact: true })).toBeVisible();
      expect(document.querySelector(centeredFooter)).not.toBeNull();
    } else {
      const stage = page.getByRole('region', { name: 'Lead', exact: true });
      await expect.element(stage).toHaveAttribute('data-nc-centered-footer');
    }
    await expect.element(composer()).toHaveAttribute('contenteditable', 'true');
    await composer().fill(message);
    await expect.element(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    await expectAcceptedMessage(send, initial !== '/');
    expectContinuousMessage(observed);
  } finally { observed.stop(); send.ack.release(); send.refetch.release(); cleanup(); client.clear(); }
});

it.each([false, true])('shows the persisted Track prompt before either read completes (system history: %s)', async withSystemHistory => {
  await page.viewport(1400, 900);
  const track = fixtureTrack('created-track', { areaId: 'project-area', leadSessionId: 'created-lead' });
  const lead = fixtureSession('created-lead', track.id, { title: 'Lead planner', isLead: true, status: 'queued' });
  const snapshot = fixtureSnapshot(track, [lead]);
  const initial = sessionItem(lead.id, 1, message, 'user');
  const items = withSystemHistory ? [initial, sessionItem(lead.id, 2, 'Workspace is ready.', 'system')] : [initial];
  const run = hold();
  const history = hold();
  const { router, client, requests } = renderDailyFixture({ initial: '/area/project-area/new', reply: async request => {
    if (request.path === '/api/v1/tracks' && request.method === 'POST') {
      return { status: 201, statusText: 'Created', body: snapshot };
    }
    if (request.path === `/api/v1/tracks/${track.id}`) return sessionReply(snapshot);
    if (request.path === `/api/v1/tracks/${track.id}/sessions`) return sessionReply([lead]);
    const url = new URL(request.path, 'http://fixture');
    if (url.pathname === `/api/v1/sessions/${lead.id}/items`) {
      const isRun = url.searchParams.get('limit') === '1';
      await (isRun ? run.promise : history.promise);
      return sessionReply({ ...sessionPage(lead, isRun ? [initial] : items), hasMoreBefore: false });
    }
    return undefined;
  } });
  const observed = watchConversation(message, () => document
    .querySelector('[data-nc-embedded-reading][aria-label="Lead"]')
    ?.checkVisibility({ visibilityProperty: true }) === true);
  try {
    await expect.element(page.getByRole('heading', { name: 'What would you like to work on?', exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'What this track should do' }).fill(message);
    await page.getByRole('button', { name: 'Create track' }).click();
    await expect.poll(() => router.state.location.pathname).toBe(`/track/${track.id}`);
    const stage = page.getByRole('region', { name: 'Lead', exact: true });
    await expect.element(sentText(message)).toBeVisible();
    const historyStatus = () => client.getQueryState(queryKeys.conversationHistory(lead.id))?.status;
    const runStatus = () => client.getQueryState(queryKeys.conversationRun(lead.id))?.status;
    await expect.poll(historyStatus).toBe('pending');
    await expect.poll(runStatus).toBe('pending');
    await expectBottomComposer();
    await expect.element(stage.getByText('Loading conversation…')).not.toBeInTheDocument();

    if (withSystemHistory) {
      history.release();
      await expect.element(stage.getByText('System update', { exact: true })).toBeVisible();
      expect(runStatus()).toBe('pending');
      await expect.element(sentText(message)).toBeVisible();
      run.release();
    } else {
      run.release();
      await expect.poll(runStatus).toBe('success');
      expect(historyStatus()).toBe('pending');
      await expect.element(sentText(message)).toBeVisible();
      history.release();
    }
    await expect.poll(historyStatus).toBe('success');
    await expect.poll(runStatus).toBe('success');
    await expect.element(stage.getByRole('combobox', { name: 'Message', exact: true })).toHaveFocus();
    await frames();
    await expect.element(sentText(message)).toBeVisible();
    const writes = requests.filter(({ method }) => method === 'POST');
    expect(writes.map(({ path }) => path)).toEqual(['/api/v1/tracks']);
    expect(writes[0].body).toMatchObject({ prompt: message });
    expect(observed.sawLoading(), 'conversation loading status appeared').toBe(false);
    expectContinuousMessage(observed);
  } finally {
    observed.stop(); run.release(); history.release(); cleanup(); client.clear();
  }
});

it('keeps the first message through draft adoption without showing an empty state', async () => {
  await page.viewport(1400, 900);
  const fixture = renderFirstMessageFixture();
  const observed = watchConversation(FIRST_MESSAGE);
  try {
    await page.getByRole('button', { name: 'New conversation', exact: true }).click();
    await expectBottomComposer();
    await composer().fill(FIRST_MESSAGE);
    await userEvent.keyboard('{Enter}');
    await expect.element(sentText(FIRST_MESSAGE)).toBeVisible();
    fixture.answerCreate();
    await expect.poll(fixture.historyCount).toBeGreaterThan(0);
    await frames();
    await expect.element(sentText(FIRST_MESSAGE)).toBeVisible();
    expect(messageCopies(FIRST_MESSAGE)).toHaveLength(1);
    await expectBottomComposer();
    fixture.releaseHistory();
    await expect.poll(() => document.querySelector('[data-nc-thread]')).not.toBeNull();
    await expect.element(composer()).toHaveAttribute('contenteditable', 'true');
    await expectBottomComposer();
    expectContinuousMessage(observed);
  } finally { observed.stop(); fixture.answerCreate(); fixture.releaseHistory(); cleanup(); fixture.client.clear(); }
});
