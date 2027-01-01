import '../../styles/entry.css';
import { fixtureTrack, fixtureSession, fixtureSnapshot } from './session-contract-fixture.ts';
import { sessionItem, sessionPage, sessionTurn, sessionInput } from './conversation-session-data.ts';
import { conversationCardId } from './conversation-read-data.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
// `@` on the real routes, in a real engine (#1881 S2): the Planner's conversation and the
// new-track sentence offer the area's tags, reports and blocks from the mentions endpoint; a
// track's assistant conversation, without an Area candidate context, offers no Report picks.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ApiRequest, ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import type { TrackTemplate } from '../../../../core/domain/track.ts';
import type { MentionCandidates } from '../../../../core/domain/presentation-types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { createAppRouter } from './public.tsx';
import { ThemeProvider } from '../theme/public.tsx';

afterEach(async () => { vi.restoreAllMocks(); cleanup(); await page.viewport(1280, 720); });

const AREA = { id: 'c1', name: 'Work', color: '#5B8DEF', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 };
const TRACK = fixtureTrack('w1', { areaId: 'c1', title: 'Test track' });
const PLANNER_CARD = fixtureSession('card-planner', 'w1', { title: 'Planner chat', isLead: true });
const ASSISTANT_ROW = fixtureSession('conv-assistant-1', 'w1', { title: 'Side chat', updatedAtMs: 30 });
const BLOCK_INSERT = '@`/研发/Deploy notes/report.md#b_1a2b`';
const CANDIDATES: MentionCandidates = {
  tags: [{ label: '部署', track_count: 2, insert: '@`tag:部署`' }],
  tracks: [{ label: 'Deploy notes', track_id: 'w9', insert: '@`/研发/Deploy notes/report.md`' }],
  blocks: [{ label: 'Rollback', block_id: 'b_1a2b', track_title: 'Deploy notes', track_id: 'w9', insert: BLOCK_INSERT }],
};

function mount(path: string, storedText: string | null = null, pluginDescription = 'Develop issues and publish changes.', running = false,
  templates: readonly TrackTemplate[] = [], workspace?: Readonly<{
    defaultCwd?: string;
    reply: (request: ApiRequest) => ApiTransportResponse | Promise<ApiTransportResponse> | undefined;
  }>,
) {
  const requests: ApiRequest[] = [];
  const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  const transport: ApiTransportPort = { send(request) {
    requests.push(request);
    const reply = workspace?.reply(request);
    if (reply !== undefined) return Promise.resolve(reply);
    if (request.path.startsWith('/api/areas/c1/mentions?q=bob')) return Promise.resolve(ok({ tags: [], tracks: [], blocks: [] }));
    if (request.path.startsWith('/api/areas/c1/mentions?')) return Promise.resolve(ok(CANDIDATES));
    if (request.path.includes('/workspace-options')) return Promise.resolve({ status: 200, statusText: 'OK', body: { defaultId: 'direct', options: [{ id: 'direct', label: 'Direct folder', description: 'Use this folder' }] } });
    if (request.method === 'POST' && request.path === '/api/v1/tracks') return new Promise<ApiTransportResponse>(() => undefined);
    if (request.path === '/api/plugins') return Promise.resolve(ok([{
      id: 'dev.example', version: '1', enabled: false, state: 'disabled',
      manifest_name: 'development', manifest_description: pluginDescription,
      has_config: false, can_uninstall: false, can_disable: true,
    }]));
    if (request.path === '/api/v1/templates') return Promise.resolve(ok(templates.map(template => ({ id: template.id, title: template.title, description: template.description }))));
    if (request.path.startsWith('/api/v1/bootstrap')) return Promise.resolve(ok({ version: 'mentions', providers: [{ provider: 'codex', supportsFork: false, available: true, models: [] }], areas: [], templates: templates.map(template => ({ id: template.id, title: template.title, description: template.description })) }));
    if (request.path === '/api/v1/areas') return Promise.resolve(ok([{ ...AREA, defaultCwd: workspace?.defaultCwd }]));
    if (request.path === '/api/v1/areas/c1/tracks?includeClosed=true') return Promise.resolve(ok([TRACK, fixtureTrack('w9', { areaId: 'c1', title: 'Deploy notes' })]));
    if (request.path === '/api/v1/tracks/w1') return Promise.resolve(ok(fixtureSnapshot(TRACK, [PLANNER_CARD, ASSISTANT_ROW])));
    if (request.path === '/api/v1/tracks/w1/sessions') return Promise.resolve(ok([ASSISTANT_ROW]));
    if (request.path.endsWith('/messages')) {
      storedText = (request.body as { content: string }).content;
      return Promise.resolve(ok(sessionInput(conversationCardId(request.path), 'input-1')));
    }
    if (request.path.endsWith('/control')) return Promise.resolve(ok({ interrupted: true }));
    if (request.path.includes('/items?')) {
      const id = conversationCardId(request.path);
      return Promise.resolve(ok(sessionPage(id === PLANNER_CARD.id ? PLANNER_CARD : ASSISTANT_ROW,
        running ? Array.from({ length: 5 }).flatMap((_, index) => [sessionItem(id, index * 2 + 1, `userMessage ${index}`, 'user'), sessionItem(id, index * 2 + 2, `agentMessage ${index}`)])
          : storedText === null ? [] : [sessionItem(id, 1, storedText, 'user')], running ? sessionTurn(id) : null)));
    }
    if (request.path === '/api/settings') return Promise.resolve(ok({}));
    return Promise.resolve(ok([]));
  } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unauthorized = createUnauthorizedChannel({ enqueue: (task) => task() });
  const router = createAppRouter({ prepareReport: prepareReportDocument, transport, client, unauthorized });
  router.update({ history: createMemoryHistory({ initialEntries: [path] }) });
  render(<QueryClientProvider client={client}><ThemeProvider><RouterProvider router={router} /></ThemeProvider></QueryClientProvider>);
  const mentionReads = () => requests.filter((request) => request.path.startsWith('/api/areas/c1/mentions?')).map((request) => request.path);
  return { requests, mentionReads, router };
}

async function openConversation(name: RegExp) {
  await page.getByRole('button', { name }).click();
  const field = page.getByRole('combobox', { name: 'Message' });
  await expect.element(field).toBeVisible();
  if (field.element().getAttribute('contenteditable') === 'true') await field.click();
}

const menu = () => page.getByRole('listbox', { name: 'Mention' });

function paste(field: Element, value: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', value);
  field.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}

it('copies a sidebar Track link or ID without navigating and pastes either into a new Track', async () => {
  await page.viewport(1440, 900);
  const { requests, router } = mount('/area/c1/new');
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  const group = page.getByRole('group', { name: 'area Work' });
  for (const [name, value] of [['Track link', 'perga://track/w9'], ['Track ID', 'w9']]) {
    (await group.getByRole('button', { name: 'Actions for track Deploy notes' }).findElement()).focus();
    await userEvent.keyboard('{Enter}');
    const submenu = page.getByRole('menuitem', { name: 'Copy', exact: true });
    if (name === 'Track ID') {
      (await submenu.findElement()).focus();
      await userEvent.keyboard('{ArrowRight}');
      await expect.element(page.getByRole('menuitem', { name: 'Track link' })).toHaveFocus();
      await userEvent.keyboard('{ArrowDown}{Enter}');
    } else {
      await submenu.hover();
      await page.getByRole('menuitem', { name, exact: true }).click();
    }
    expect(copy).toHaveBeenLastCalledWith(value);
    expect(router.state.location.pathname).toBe('/area/c1/new');
    await field.click();
    await userEvent.keyboard('{End}');
    if (name === 'Track ID') await userEvent.keyboard('@/');
    paste(field.element(), value);
  }
  expect(field.element().querySelectorAll('[data-nc-composer-token]')).toHaveLength(2);
  await page.getByRole('button', { name: 'Create track' }).click();
  const created = () => requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks');
  await expect.poll(() => created()?.body).toMatchObject({ prompt: '@`[Deploy notes](perga://track/w9)`\u00a0'.repeat(2) });
});

it('drops a sidebar Track into a sentence and opens the exact Track from the sent message', async () => {
  await page.viewport(1440, 900);
  const { requests, router } = mount('/track/w1');
  await openConversation(/Conversation Planner chat/);
  const field = page.getByRole('combobox', { name: 'Message' });
  await userEvent.keyboard('Check before launch');
  const row = page.getByRole('group', { name: 'area Work' }).getByRole('button', { name: /^Track Deploy notes/ });
  const range = document.createRange();
  range.setStart(field.element().firstChild!, 6);
  range.collapse(true);
  const point = range.getBoundingClientRect();
  const rect = field.element().getBoundingClientRect();
  await userEvent.dragAndDrop(await row.findElement(), field.element(), {
    targetPosition: { x: point.left - rect.left, y: point.top + point.height / 2 - rect.top },
  });
  await expect.element(field).toHaveTextContent('Check Deploy notes before launch');
  expect(router.state.location.pathname).toBe('/track/w1');
  const sends = () => requests.filter(request => request.path.endsWith('/messages'));
  expect(sends()).toHaveLength(0);
  await userEvent.keyboard('again {Enter}');
  await expect.poll(sends).toHaveLength(1);
  expect(sends()[0].body).toMatchObject({ content: 'Check @`[Deploy notes](perga://track/w9)`\u00a0again before launch' });
  await page.getByRole('button', { name: 'Open track Deploy notes' }).click();
  await expect.poll(() => router.state.location.pathname).toBe('/track/w9');
});

it('keeps the gap with the original chip when another Track is dropped on its label', async () => {
  await page.viewport(1280, 720);
  mount('/area/c1/new');
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  const source = page.getByRole('group', { name: 'area Work' }).getByRole('button', { name: /^Track Test track/ });
  await expect.element(source).toBeVisible();
  await field.click();
  paste(field.element(), 'perga://track/w9');
  const chip = field.getByText('Deploy notes');
  await userEvent.dragAndDrop(source.element(), await chip.findElement());
  expect(field.element().textContent).toBe('Deploy notes\u00a0Test track\u00a0');
  await userEvent.keyboard('{Backspace}');
  expect(field.element().textContent).toBe('Deploy notes\u00a0');
});

it('keeps the selected ID when choosing between identical Track titles', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/track/w1', null, '', false, [], {
    reply: request => request.path === '/api/v1/areas/c1/tracks?includeClosed=true'
      ? { status: 200, statusText: 'OK', body: [TRACK, ...['trk_a1234567', 'trk_b1234567'].map(id =>
          fixtureTrack(id, { areaId: 'c1', title: 'Release notes', cwd: '/demo' }))] }
      : undefined,
  });
  await openConversation(/Conversation Planner chat/);
  await userEvent.keyboard('Compare @/Release');
  await expect.element(menu().getByText(/a1234567/)).toBeVisible();
  await menu().getByText(/b1234567/).click();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => requests.find(request => request.path.endsWith('/messages'))?.body)
    .toMatchObject({ content: 'Compare @`[Release notes · b1234567](perga://track/trk_b1234567)`' });
});

it('keeps unknown, own and mixed Track links as text and ignores self drops', async () => {
  await page.viewport(1440, 900);
  mount('/track/w1');
  await openConversation(/Conversation Planner chat/);
  const field = page.getByRole('combobox', { name: 'Message' });
  const values = ['perga://track/w1', 'perga://track/missing', 'See perga://track/w9'];
  for (const text of values) paste(field.element(), text);
  const self = page.getByRole('group', { name: 'area Work' }).getByRole('button', { name: /^Track Test track/ });
  await userEvent.dragAndDrop(await self.findElement(), field.element());
  expect(field.element().textContent).toBe(values.join(''));
  expect(field.element().querySelector('[data-nc-composer-token]')).toBeNull();
});

it('keeps the / command in the Planner conversation', async () => {
  await page.viewport(1440, 900);
  mount('/track/w1');
  await openConversation(/Conversation Planner chat/);
  await userEvent.keyboard('/');
  await expect.element(page.getByRole('listbox', { name: 'Commands' }).getByRole('option', { name: /^new/ })).toBeVisible();
});

it.each([
  ['@', 'ask @bob', 'No matches'],
  ['/', 'check /tmp/x', 'No command by that name'],
])('sends over an empty %s menu once and keeps the Planner drawer open', async (_, text, empty) => {
  await page.viewport(1440, 900);
  const { requests } = mount('/track/w1');
  await openConversation(/Conversation Planner chat/);
  await userEvent.keyboard(text);
  await expect.element(page.getByText(empty)).toBeVisible();
  await userEvent.keyboard('{Enter}');
  const sends = () => requests.filter((request) => request.path.endsWith('/messages'))
    .map((request) => (request.body as { content: string }).content);
  await expect.poll(sends).toEqual([text]);
  /* A frame for a close the send might have set off. */
  await new Promise((resolve) => { requestAnimationFrame(resolve); });
  await expect.element(page.getByRole('combobox', { name: 'Message' })).toBeVisible();
  expect(sends()).toEqual([text]);
});

/** axe aria-allowed-attr: a combobox may not carry `aria-multiline` (#1891 drops the workaround). */
async function expectComboboxWithoutMultiline(name: string) {
  const field = await page.getByRole('combobox', { name }).findElement();
  await expect.poll(() => field.hasAttribute('aria-multiline')).toBe(false);
}

it('keeps aria-multiline off both trigger-bearing fields through mount, typing and a send', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/track/w1');
  await openConversation(/Conversation Planner chat/);
  await expectComboboxWithoutMultiline('Message');
  await userEvent.keyboard('ask @/Deploy');
  await expect.element(menu().getByRole('option').first()).toBeVisible();
  await expectComboboxWithoutMultiline('Message');
  await userEvent.keyboard('{Escape}{Enter}');
  await expect.poll(() => requests.filter((request) => request.path.endsWith('/messages')).length).toBe(1);
  await expectComboboxWithoutMultiline('Message');
  cleanup();

  mount('/area/c1/new');
  const sentence = page.getByRole('combobox', { name: 'What this track should do' });
  await expectComboboxWithoutMultiline('What this track should do');
  await sentence.click();
  await userEvent.keyboard('Continue @/Deploy');
  await expect.element(menu().getByRole('option').first()).toBeVisible();
  await expectComboboxWithoutMultiline('What this track should do');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expectComboboxWithoutMultiline('What this track should do');
});

it('dismisses the navigation preview without turning the next Escape into Stop', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/track/w1', null, 'Development', true);
  await openConversation(/Conversation Planner chat/);
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect.element(stop).toBeVisible();
  const marker = page.getByRole('button', { name: 'Jump to exchange 3: userMessage 2' });
  await marker.hover();
  await expect.poll(() => document.querySelector('[data-nc-rail-preview]')).not.toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => document.querySelector('[data-nc-rail-preview]')).toBeNull();
  expect(requests.filter(request => request.path.endsWith('/control'))).toHaveLength(0);
  await expect.element(stop).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(requests.filter(request => request.path.endsWith('/control'))).toHaveLength(0);
  await expect.element(stop).toBeVisible();
});

it('loads v1 template documentation after @ and preserves its chip in the first message', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/area/c1/new', null, '', false, [{
    id: 'small-change', title: 'Small change', description: 'Implement a focused change',
    availability: { status: 'ready' }, tasks: [],
  }]);
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await expect.element(field).toBeVisible();
  expect(requests.some(request => request.path === '/api/v1/templates')).toBe(false);
  await field.click();
  await userEvent.keyboard('Use @');
  await expect.element(menu().getByRole('option', { name: /^Templates/ })).toBeVisible();
  await menu().getByRole('option', { name: /^Templates/ }).click();
  await expect.element(field).toHaveTextContent('Use @:');
  await expect.element(menu().getByRole('option', { name: /Small change/ })).toBeVisible();
  await menu().getByRole('option', { name: /Small change/ }).click();
  expect(field.element().querySelector('[data-nc-composer-token]')?.textContent).toBe('Small change');
  await page.screenshot({ path: './__screenshots__/new-track-template-mention.png' });
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => requests.filter(request => request.method === 'POST' && request.path === '/api/v1/tracks').length).toBe(1);
  expect(requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks')!.body).toMatchObject({
    areaId: 'c1',
    provider: 'codex',
  });
  expect(requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks')!.body).toHaveProperty('prompt', 'Use @`template:small-change`\u00a0');
});

it('finds files in the default workspace before creation and sends the selected relative path', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/area/c1/new', null, '', false, [], {
    defaultCwd: '/work/repo',
    reply(request) {
      const url = new URL(request.path, 'https://fixture.invalid');
      if (url.pathname !== '/api/v1/areas/c1/workspace-files/search') return undefined;
      expect(url.searchParams.get('cwd')).toBe('/work/repo');
      expect(url.searchParams.get('workspaceOptionId')).toBe('direct');
      return { status: 200, statusText: 'OK', body: { paths: ['docs/Release Notes.md'], truncated: false } };
    },
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('Review @relnot');
  await menu().getByRole('option', { name: /Release Notes\.md/ }).click({ timeout: 5000 });
  expect(field.element().querySelector('[data-nc-composer-token]')?.textContent).toBe('Release Notes.md');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks')?.body)
    .toMatchObject({ cwd: '/work/repo', workspaceOptionId: 'direct', prompt: 'Review `docs/Release Notes.md`\u00a0' });
});

it('drills into a directory with spaces and selects an absolute file with a line range before creation', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/area/c1/new', null, '', false, [], {
    reply(request) {
      const url = new URL(request.path, 'https://fixture.invalid');
      if (url.pathname !== '/api/v1/fs/listdir' || url.searchParams.get('literal') !== 'true') return undefined;
      const path = url.searchParams.get('path');
      if (path === '/logs') return { status: 200, statusText: 'OK', body: {
        path: '/logs', parent: '/', entries: [{ name: 'Project notes', isDir: true, isSymlink: false }],
      } };
      if (path === '/logs/Project notes') return { status: 200, statusText: 'OK', body: {
        path: '/logs/Project notes', parent: '/logs', entries: [{ name: 'Release Notes.md', isDir: false, isSymlink: false }],
      } };
      return undefined;
    },
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('Review @');
  await menu().getByRole('option', { name: /^Files\b/ }).click({ timeout: 5000 });
  await userEvent.keyboard('/logs/pro');
  await expect.element(menu().getByRole('option', { name: /Project notes/ }), { timeout: 5000 }).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(field).toHaveTextContent('Review @file:/logs/Project notes/');
  await userEvent.keyboard('Release No:4-7');
  await expect.element(menu().getByRole('option', { name: /Release Notes\.md/ }), { timeout: 5000 }).toBeVisible();
  await userEvent.keyboard('{Tab}');
  expect(field.element().querySelector('[data-nc-composer-token]')?.textContent).toBe('Release Notes.md');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks')?.body)
    .toMatchObject({ prompt: 'Review `/logs/Project notes/Release Notes.md`:4-7\u00a0' });
});

it('keeps late file candidates from the previous workspace option out of the new-track picker', async () => {
  await page.viewport(1440, 900);
  let resolveOlder!: (response: ApiTransportResponse) => void;
  const older = new Promise<ApiTransportResponse>(resolve => { resolveOlder = resolve; });
  const { requests } = mount('/area/c1/new', null, '', false, [], {
    defaultCwd: '/work/repo',
    reply(request) {
      const url = new URL(request.path, 'https://fixture.invalid');
      if (url.pathname.endsWith('/workspace-options')) return { status: 200, statusText: 'OK', body: {
        defaultId: 'git', options: [{ id: 'git', label: 'Git worktree', description: 'Use the committed tree' },
          { id: 'direct', label: 'Direct folder', description: 'Use this folder' }],
      } };
      if (!url.pathname.endsWith('/workspace-files/search')) return undefined;
      if (url.searchParams.get('workspaceOptionId') === 'git') return older;
      return { status: 200, statusText: 'OK', body: { paths: ['docs/Current notes.md'], truncated: false } };
    },
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('Review @file:notes');
  const olderRequest = () => requests.find(request => request.path.includes('/workspace-files/search?')
    && request.path.includes('workspaceOptionId=git'));
  await expect.poll(() => olderRequest()?.signal?.aborted).toBe(false);

  await page.getByRole('button', { name: /^Repo: repo/ }).click();
  await page.getByRole('menuitem', { name: /^Direct folder/ }).click();
  await expect.poll(() => olderRequest()?.signal?.aborted, { timeout: 2500 }).toBe(true);
  await field.fill('Review @file:notes');
  const current = menu().getByRole('option', { name: /Current notes/ });
  await expect.element(current).toBeVisible();
  await act(async () => {
    resolveOlder({ status: 200, statusText: 'OK', body: { paths: ['docs/Old notes.md'], truncated: false } });
    await older;
  });
  await expect.element(menu().getByRole('option', { name: /Old notes/ })).not.toBeInTheDocument();
  await current.click();
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => requests.find(request => request.method === 'POST' && request.path === '/api/v1/tracks')?.body)
    .toMatchObject({ workspaceOptionId: 'direct', prompt: 'Review `docs/Current notes.md`\u00a0' });
});

it('keeps an unresolved file query in the draft without breaking Track citations', async () => {
  await page.viewport(1440, 900);
  const { requests } = mount('/area/c1/new', null, '', false, [], {
    reply: request => request.path.startsWith('/api/v1/fs/listdir?')
      ? { status: 403, statusText: 'Forbidden', body: { code: 'forbidden', message: 'Access denied' } }
      : undefined,
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('@file:/unavailable/notes');
  await expect.element(menu().getByText('Files unavailable'), { timeout: 5000 }).toBeVisible();
  await userEvent.keyboard('{Enter}');
  expect(requests.some(request => request.method === 'POST' && request.path === '/api/v1/tracks')).toBe(false);
  await userEvent.keyboard('{Escape}');
  await field.fill('@/Deploy');
  await expect.element(menu().getByRole('option', { name: /Deploy notes/ })).toBeVisible();
});

it('cancels a superseded directory request even when the updated prefix uses the same directory', async () => {
  await page.viewport(1440, 900);
  const folder = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  let lookups = 0;
  const { requests } = mount('/area/c1/new', null, '', false, [], {
    reply(request) {
      if (!request.path.startsWith('/api/v1/fs/listdir?')) return undefined;
      ++lookups;
      if (lookups === 1) return new Promise<ApiTransportResponse>(() => undefined);
      return folder({ path: '/logs', parent: '/', entries: [{ name: 'Report.md', isDir: false, isSymlink: false }] });
    },
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('@file:/logs/re');
  await expect.poll(() => lookups).toBe(1);
  await userEvent.keyboard('p');
  await expect.element(menu().getByRole('option', { name: /Report\.md/ }), { timeout: 2500 }).toBeVisible();
  const lookupsMade = requests.filter(request => request.path.startsWith('/api/v1/fs/listdir?'));
  expect(lookupsMade).toHaveLength(2);
  expect(lookupsMade[0]?.signal?.aborted).toBe(true);
});

it('drills down into a directory candidate whose name contains a literal CR and LF', async () => {
  await page.viewport(1440, 900);
  const directory = 'first\r\nsecond';
  const folder = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  mount('/area/c1/new', null, '', false, [], {
    reply(request) {
      const url = new URL(request.path, 'https://fixture.invalid');
      if (url.pathname !== '/api/v1/fs/listdir') return undefined;
      const path = url.searchParams.get('path');
      if (path === '/logs') return folder({ path, parent: '/', entries: [{ name: directory, isDir: true, isSymlink: false }] });
      if (path === '/logs/' + directory) return folder({
        path, parent: '/logs', entries: [{ name: 'Report.md', isDir: false, isSymlink: false }],
      });
      return undefined;
    },
  });
  const field = page.getByRole('combobox', { name: 'What this track should do' });
  await field.click();
  await userEvent.keyboard('@file:/logs/first');
  await menu().getByRole('option', { name: /first second/ }).click();
  await expect.element(menu().getByRole('option', { name: /Report\.md/ }), { timeout: 2500 }).toBeVisible();
});
