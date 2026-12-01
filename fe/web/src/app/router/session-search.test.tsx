import { onlineManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApiTransportResponse } from '../../../../core/api/types.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { platformShortcutLabel } from './search-interaction.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';
import { fixtureReport, fixtureSession, fixtureSessionSearchItem, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});
afterEach(() => {
  cleanup();
  document.getElementById('root')?.remove();
  if (scrollIntoView === undefined) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  else Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoView);
  vi.restoreAllMocks();
});

const path = '/api/v1/sessions/search';
const press = (key: string, more: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement ?? window, { key, ctrlKey: true, ...more });
const searchBox = () => screen.findByRole('combobox', { name: 'Search conversations' });
const launch = async () => {
  await screen.findByRole('button', { name: 'Search conversations' });
  press('k');
  return searchBox();
};

it('isolates the file and session shortcuts, and respects terminal focus, IME and the modal guard', async () => {
  renderSessionFixture({ initial: '/track/daily', reply: request => request.path.startsWith(path)
    ? sessionReply({ items: [], nextCursor: null }) : undefined });
  await screen.findByRole('button', { name: 'Track actions for Renamed daily Track' });
  const terminal = document.createElement('div');
  terminal.setAttribute('data-nc-xterm', '');
  const input = document.createElement('input');
  terminal.append(input);
  document.body.append(terminal);
  try {
    input.focus();
    expect(press('k')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    input.blur();
    expect(press('k', { isComposing: true })).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    press('p');
    const files = await screen.findByRole('dialog', { name: 'Open a file' });
    vi.spyOn(files, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
    press('k');
    expect(screen.queryByRole('dialog', { name: 'Search conversations' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    press('k', { ctrlKey: false, metaKey: true });
    const sessions = await screen.findByRole('dialog', { name: 'Search conversations' });
    vi.spyOn(sessions, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
    press('p');
    expect(screen.queryByRole('dialog', { name: 'Open a file' })).toBeNull();
  } finally { terminal.remove(); }
});

it('opens through the collapsed desktop rail and mobile Workspace entries', async () => {
  const reply = (request: { path: string }) => request.path.startsWith(path)
    ? sessionReply({ items: [], nextCursor: null }) : undefined;
  renderSessionFixture({ initial: '/track/daily', reply });
  fireEvent.click(await screen.findByRole('button', { name: 'Collapse sidebar' }));
  const collapsed = screen.getByRole('button', { name: 'Search conversations' });
  expect(collapsed.getAttribute('aria-label')).toBe('Search conversations');
  expect(collapsed.getAttribute('title')).toBe(`Search conversations (${platformShortcutLabel('K')})`);
  expect(collapsed.getAttribute('aria-keyshortcuts')).toBe('Control+K Meta+K');
  fireEvent.click(collapsed);
  await searchBox();
  cleanup();
  document.getElementById('root')?.remove();

  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ ...matchMedia(query), matches: query.includes('width') }));
  const view = renderSessionFixture({ initial: '/workspace', reply });
  expect(await screen.findByRole('heading', { name: 'Workspace' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Search conversations' }));
  await searchBox();
  expect(screen.queryByRole('radio', { name: 'Current Track' })).toBeNull();
  expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  await waitFor(() => expect(view.requests.some(request => request.path === path)).toBe(true));
  expect(view.router.history.location.href).toBe('/workspace');
});

it('has no button, hotkey or search request with a share scope', async () => {
  const { requests } = renderSessionFixture({ initial: '/track/daily', shareScope: { trackId: 'daily' } });
  await screen.findByRole('button', { name: 'Track actions for Renamed daily Track' });
  expect(screen.queryByRole('button', { name: 'Search conversations' })).toBeNull();
  expect(press('k')).toBe(true);
  expect(screen.queryByRole('dialog', { name: 'Search conversations' })).toBeNull();
  expect(requests.some(request => request.path.startsWith(path))).toBe(false);
});

it('uses cursor-scoped queries, debounces typing, aborts obsolete reads, and retries explicitly', async () => {
  let fail = true;
  const { requests } = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (!request.path.startsWith(path)) return undefined;
    const query = new URL(request.path, 'http://fixture').searchParams;
    if (query.get('q') === 'held') return new Promise<ApiTransportResponse>(resolve => {
      request.signal?.addEventListener('abort', () => resolve(sessionReply({ items: [], nextCursor: null })));
    });
    if (query.has('cursor') && fail) {
      fail = false;
      return { status: 500, statusText: 'Error', body: {} };
    }
    return sessionReply(query.has('cursor')
      ? { items: [fixtureSessionSearchItem({ sessionId: 's2', title: 'Second page' })], nextCursor: null }
      : { items: [fixtureSessionSearchItem()], nextCursor: query.has('areaId') ? 'page-2' : null });
  } });
  await screen.findByRole('button', { name: 'Track actions for Renamed daily Track' });
  const input = await launch();
  await screen.findByRole('option', { name: /Other conversation/ });
  expect(screen.getAllByRole('radio').map(radio => radio.textContent)).toEqual(['All', 'Current Area', 'Current Track']);
  expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  expect(requests.some(request => request.path === path)).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'Current Area' }));
  await screen.findByRole('option', { name: /Other conversation/ });
  expect(requests.some(request => request.path === `${path}?areaId=daily-area`)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByText('Could not load more conversations.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('option', { name: /Second page/ });
  expect(screen.getByRole('option', { name: /Other conversation/ })).toBeTruthy();
  expect(requests.filter(request => request.path === `${path}?areaId=daily-area&cursor=page-2`)).toHaveLength(2);
  fireEvent.click(screen.getByRole('radio', { name: 'Current Track' }));
  await waitFor(() => expect(requests.some(request => request.path === `${path}?trackId=daily`)).toBe(true));
  fireEvent.change(input, { target: { value: 'discarded' } });
  fireEvent.change(input, { target: { value: 'held' } });
  await waitFor(() => expect(requests.some(request => request.path.includes('q=held'))).toBe(true));
  const obsolete = requests.find(request => request.path.includes('q=held'))!;
  expect(requests.some(request => request.path.includes('q=discarded'))).toBe(false);
  expect(obsolete.signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('radio', { name: 'All' }));
  await waitFor(() => expect(obsolete.signal?.aborted).toBe(true));
  await waitFor(() => expect(requests.some(request => request.path === `${path}?q=held`)).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(requests.find(request => request.path === `${path}?q=held`)?.signal?.aborted).toBe(true));
});

it('reloads page one on Retry when the next-page cursor expires', async () => {
  let expired = false;
  const { requests } = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (request.path === `${path}?cursor=page-2`) {
      expired = true;
      return { status: 400, statusText: 'Bad Request', body: { code: 'invalid_argument', error: 'Invalid session search cursor.' } };
    }
    if (request.path === path) return sessionReply(expired
      ? { items: [fixtureSessionSearchItem({ title: 'Reloaded page one' })], nextCursor: null }
      : { items: [fixtureSessionSearchItem()], nextCursor: 'page-2' });
    return undefined;
  } });
  await launch();
  fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
  await screen.findByText('Search results expired. Retry to reload.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('option', { name: /Reloaded page one/ });
  expect(requests.filter(request => request.path.startsWith(path)).map(request => request.path))
    .toEqual([path, `${path}?cursor=page-2`, path]);
});

it('opens the existing same-Track session with the exact file, line, anchor and history entry intact', async () => {
  const view = renderSessionFixture({ initial: '/track/daily?file=README.md&line=3#prose',
    reply: request => {
      if (request.path.startsWith(path)) return sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: null });
      if (request.path === '/api/v1/tracks/daily/files?path=README.md') return sessionReply({
        relativePath: 'README.md', isDirectory: false, content: '# README\n\nHighlighted paragraph.', truncated: false,
      });
      return undefined;
    } });
  view.items.set('second-planner', [sessionItem('second-planner', 1, 'Same Track transcript.')]);
  const file = await screen.findByRole('region', { name: 'File README.md' });
  const highlight = await screen.findByText('Highlighted paragraph.');
  expect(file.querySelector('[data-nc-markdown-highlight]')).toBe(highlight);
  const before = view.router.history.location;
  const historyLength = view.router.history.length;
  const input = await launch();
  await screen.findByRole('option', { name: /Other conversation/ });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('Same Track transcript.');
  expect(view.router.history.location).toEqual(before);
  expect(view.router.history.length).toBe(historyLength);
  expect(file.querySelector('[data-nc-markdown-highlight]')).toBe(highlight);
});

it.each([
  { kind: 'track', trackId: 'target', href: '/track/target', memoryAreaId: null, dailyDate: null },
  { kind: 'daily', trackId: 'daily', href: '/?day=2026-10-04', memoryAreaId: null, dailyDate: '2026-10-04' },
  { kind: 'memory', trackId: 'target', href: '/memory', memoryAreaId: null, dailyDate: null },
  { kind: 'memory', trackId: 'target', href: '/area/project-area/memory', memoryAreaId: 'project-area', dailyDate: null },
] as const)('consumes a $kind arrival once at $href and opens the matched transcript', async ({ kind, trackId, href, memoryAreaId, dailyDate }) => {
  const session = fixtureSession('wanted', trackId, { title: 'Wanted conversation' });
  const track = fixtureTrack(trackId, { areaId: kind === 'daily' ? 'sys_daily' : kind === 'memory' ? 'sys_memory' : 'project-area' });
  const view = renderSessionFixture({ initial: '/track/project?panel=tasks#prose', reply: request => {
    if (request.path.startsWith(path)) return sessionReply({ items: [fixtureSessionSearchItem({
      sessionId: session.id, title: session.title, trackId, trackKind: kind, dailyDate, memoryAreaId,
    })], nextCursor: null });
    if (request.path.startsWith('/api/v1/memory/') && request.path.endsWith('/track')) return sessionReply({
      scopeKey: memoryAreaId === null ? 'global' : `area:${memoryAreaId}`, areaId: memoryAreaId, trackId, leadSessionId: session.id,
    });
    if (request.path === `/api/v1/tracks/${trackId}`) return sessionReply(fixtureSnapshot(track, [session], fixtureReport('# Target report')));
    if (request.path.startsWith('/api/v1/sessions/wanted/items?')) {
      return sessionReply(sessionPage(session, [sessionItem(session.id, 1, 'Wanted transcript.')]));
    }
    return undefined;
  } });
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Wanted conversation/ }));
  await screen.findByText('Wanted transcript.');
  expect(view.router.history.location.href).toBe(href);
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  expect(view.router.history.length).toBe(2);
  if (kind === 'track') expect(view.router.history.location.state.ncResumeTrackView).toBe(false);
  if (kind !== 'track') {
    await launch();
    expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('radio', { name: 'Current Area' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Current Track' })).toBeTruthy();
  }
});

it('clears an arrival for a deleted session and leaves the target report visible', async () => {
  const view = renderSessionFixture({ initial: '/track/daily', reply: request => request.path.startsWith(path)
    ? sessionReply({ items: [fixtureSessionSearchItem({ trackId: 'project', sessionId: 'gone', title: 'Gone' })], nextCursor: null })
    : undefined });
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Gone/ }));
  await screen.findByText('This conversation no longer exists.');
  expect(view.router.history.location.href).toBe('/track/project');
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  expect(view.requests.some(request => request.path.includes('/sessions/gone/items?'))).toBe(false);
});

it('ignores a slower arrival after the user picks a second Track', async () => {
  let releaseSlow!: (response: ApiTransportResponse) => void;
  const slow = new Promise<ApiTransportResponse>(resolve => { releaseSlow = resolve; });
  const first = fixtureSession('first', 'slow', { title: 'Slow conversation' });
  const second = fixtureSession('second', 'fast', { title: 'Fast conversation' });
  const view = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (request.path === '/api/v1/tracks/slow') return slow;
    if (request.path === '/api/v1/tracks/fast') return sessionReply(fixtureSnapshot(fixtureTrack('fast'), [second]));
    if (request.path.startsWith('/api/v1/sessions/second/items?')) {
      return sessionReply(sessionPage(second, [sessionItem(second.id, 1, 'Fast transcript.')]));
    }
    if (request.path.startsWith(path)) return sessionReply({
      items: [first, second].map(session => fixtureSessionSearchItem({ trackId: session.trackId, sessionId: session.id, title: session.title })),
      nextCursor: null,
    });
    return undefined;
  } });
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Slow conversation/ }));
  await waitFor(() => expect(view.router.history.location.state.ncOpenSession?.sessionId).toBe('first'));
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Fast conversation/ }));
  await screen.findByText('Fast transcript.');
  await act(async () => { releaseSlow(sessionReply(fixtureSnapshot(fixtureTrack('slow'), [first]))); await slow; });
  expect(view.router.history.location.href).toBe('/track/fast');
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  expect(view.router.history.length).toBe(2);
  act(() => view.router.history.back());
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/track/daily'));
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  expect(view.requests.some(request => request.path.includes('/sessions/first/items?'))).toBe(false);
});

it('waits for fresh track detail when cached snapshot misses a new session or retains a deleted one', async () => {
  let releaseFresh!: (response: ApiTransportResponse) => void;
  const freshDetail = new Promise<ApiTransportResponse>(resolve => { releaseFresh = resolve; });
  const targetTrack = fixtureTrack('target', { areaId: 'project-area', title: 'Cached Track' });
  const existing = fixtureSession('existing', 'target', { isLead: true, title: 'Lead' });
  const created = fixtureSession('created', 'target', { title: 'Created later' });
  const view = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (request.path.startsWith(path)) return sessionReply({
      items: [fixtureSessionSearchItem({ trackId: 'target', sessionId: created.id, title: created.title })],
      nextCursor: null,
    });
    if (request.path === '/api/v1/tracks/target') return freshDetail;
    if (request.path.startsWith(`/api/v1/sessions/${created.id}/items?`)) {
      return sessionReply(sessionPage(created, [sessionItem(created.id, 1, 'Freshly created transcript.')]));
    }
    return undefined;
  } });
  view.client.setQueryData(queryKeys.trackDetail('target'), fixtureSnapshot(targetTrack, [existing], fixtureReport('# Cached')));
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Created later/ }));
  await waitFor(() => expect(view.router.history.location.pathname).toBe('/track/target'));
  expect(view.router.history.location.state.ncOpenSession).toEqual({ trackId: 'target', sessionId: created.id });
  expect(screen.queryByText('This conversation no longer exists.')).toBeNull();
  await act(async () => { releaseFresh(sessionReply(fixtureSnapshot(targetTrack, [existing, created], fixtureReport('# Fresh')))); await freshDetail; });
  await screen.findByText('Freshly created transcript.');
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();

  cleanup();
  document.getElementById('root')?.remove();

  let releaseDeleted!: (response: ApiTransportResponse) => void;
  const deletedDetail = new Promise<ApiTransportResponse>(resolve => { releaseDeleted = resolve; });
  const removed = fixtureSession('removed', 'target', { title: 'Deleted later' });
  const deletedView = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (request.path.startsWith(path)) return sessionReply({
      items: [fixtureSessionSearchItem({ trackId: 'target', sessionId: removed.id, title: removed.title })],
      nextCursor: null,
    });
    if (request.path === '/api/v1/tracks/target') return deletedDetail;
    return undefined;
  } });
  deletedView.client.setQueryData(queryKeys.trackDetail('target'), fixtureSnapshot(targetTrack, [existing, removed], fixtureReport('# Cached')));
  await launch();
  fireEvent.click(await screen.findByRole('option', { name: /Deleted later/ }));
  await waitFor(() => expect(deletedView.router.history.location.pathname).toBe('/track/target'));
  expect(deletedView.router.history.location.state.ncOpenSession).toEqual({ trackId: 'target', sessionId: removed.id });
  expect(deletedView.requests.some(request => request.path.includes(`/sessions/${removed.id}/items?`))).toBe(false);
  await act(async () => { releaseDeleted(sessionReply(fixtureSnapshot(targetTrack, [existing], fixtureReport('# Fresh')))); await deletedDetail; });
  await screen.findByText('This conversation no longer exists.');
  expect(deletedView.router.history.location.state.ncOpenSession).toBeUndefined();
  expect(deletedView.requests.some(request => request.path.includes(`/sessions/${removed.id}/items?`))).toBe(false);
});

it('holds an arrival while offline detail refetch is paused and consumes it after reconnect', async () => {
  const targetTrack = fixtureTrack('target', { areaId: 'project-area', title: 'Offline Track' });
  const existing = fixtureSession('existing', 'target', { isLead: true, title: 'Lead' });
  const created = fixtureSession('reconnected', 'target', { title: 'After reconnect' });
  const view = renderSessionFixture({ initial: '/track/daily', reply: request => {
    if (request.path.startsWith(path)) return sessionReply({
      items: [fixtureSessionSearchItem({ trackId: 'target', sessionId: created.id, title: created.title })],
      nextCursor: null,
    });
    if (request.path === '/api/v1/tracks/target') {
      return sessionReply(fixtureSnapshot(targetTrack, [existing, created], fixtureReport('# Reconnected')));
    }
    if (request.path.startsWith(`/api/v1/sessions/${created.id}/items?`)) {
      return sessionReply(sessionPage(created, [sessionItem(created.id, 1, 'Opened after reconnect.')]));
    }
    return undefined;
  } });
  view.client.setQueryData(queryKeys.trackDetail('target'), fixtureSnapshot(targetTrack, [existing], fixtureReport('# Cached')));
  await launch();
  const option = await screen.findByRole('option', { name: /After reconnect/ });
  try {
    act(() => onlineManager.setOnline(false));
    fireEvent.click(option);
    await waitFor(() => expect(view.router.history.location.pathname).toBe('/track/target'));
    expect(view.router.history.location.state.ncOpenSession).toEqual({ trackId: 'target', sessionId: created.id });
    expect(screen.queryByText('This conversation no longer exists.')).toBeNull();
    act(() => onlineManager.setOnline(true));
    await screen.findByText('Opened after reconnect.');
    expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  } finally {
    act(() => onlineManager.setOnline(true));
  }
});

it('stacks global search over Settings via Ctrl/Cmd+K defaulting to All, preserves Settings state on Esc, and returns on Back', async () => {
  const target = fixtureSession('from-settings', 'project', { title: 'Opened from Settings' });
  const view = renderSessionFixture({ initial: '/settings', reply: request => {
    if (request.path.startsWith(path)) return sessionReply({
      items: [fixtureSessionSearchItem({ trackId: 'project', sessionId: target.id, title: target.title })],
      nextCursor: null,
    });
    if (request.path === '/api/v1/tracks/project') {
      return sessionReply(fixtureSnapshot(fixtureTrack('project'), [target], fixtureReport('# Project from settings')));
    }
    if (request.path.startsWith(`/api/v1/sessions/${target.id}/items?`)) {
      return sessionReply(sessionPage(target, [sessionItem(target.id, 1, 'Transcript from settings.')]));
    }
    return undefined;
  } });
  const settingsDialog = await screen.findByRole('dialog', { name: 'Settings' });
  const settingsPortal = settingsDialog.closest('[data-nc-dialog-portal]');
  expect(settingsPortal).not.toBeNull();
  const plannersButton = screen.getByRole('button', { name: 'Planners' });
  plannersButton.focus();
  vi.spyOn(settingsDialog.firstElementChild!, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  press('k');
  const input = await searchBox();
  expect(input.closest('[role="dialog"]')).not.toBe(settingsDialog);
  expect(settingsPortal?.hasAttribute('inert')).toBe(true);
  expect(settingsPortal?.getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByRole('radio', { name: 'Current Area' })).toBeNull();
  expect(screen.queryByRole('radio', { name: 'Current Track' })).toBeNull();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBe(settingsDialog);
  expect(settingsPortal?.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(plannersButton);

  press('k');
  fireEvent.click(await screen.findByRole('option', { name: /Opened from Settings/ }));
  await screen.findByText('Transcript from settings.');
  expect(view.router.history.location.href).toBe('/track/project');
  act(() => view.router.history.back());
  await waitFor(() => expect(view.router.state.location.pathname).toBe('/settings'));
  await screen.findByRole('dialog', { name: 'Settings' });
});

it('formats platform shortcut labels for Apple and non-Apple platforms', () => {
  const original = Object.getOwnPropertyDescriptor(window, 'navigator');
  try {
    Object.defineProperty(window, 'navigator', { configurable: true, value: { userAgentData: { platform: 'macOS' }, platform: 'MacIntel', userAgent: '' } });
    expect(platformShortcutLabel('K')).toBe('⌘K');
    Object.defineProperty(window, 'navigator', { configurable: true, value: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' } });
    expect(platformShortcutLabel('K')).toBe('Ctrl+K');
  } finally {
    if (original !== undefined) Object.defineProperty(window, 'navigator', original);
  }
});
