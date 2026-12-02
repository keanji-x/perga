import { act,cleanup,fireEvent,screen,waitFor,within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach,expect,it,vi } from 'vitest';
import { queryKeys } from '../providers/query-keys.ts';
import { openTerminalCommand,setupWorkbench,terminal,terminalCommandInput } from './terminal-workbench-fixture.tsx';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); vi.restoreAllMocks(); });

it.each(['main', 'draft'] as const)('dispatches /terminal from the %s pane to the latest committed card list and pending intent', async pane => {
  const fixture = setupWorkbench({ defer: true, failure: 'definite' });
  await userEvent.click(await screen.findByRole('button', { name: pane === 'draft' ? /^New conversation$/u : 'Conversation Main discussion' }));
  const command = async (input: HTMLElement, text: string) => {
    await waitFor(() => expect(input.getAttribute('contenteditable')).toBe('true'));
    input.textContent = text; fireEvent.input(input);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })
      .matches(':disabled, [aria-disabled="true"]')).toBe(false));
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  };
  const input = await screen.findByRole('combobox', { name: 'Message' });
  if (pane === 'main') {
    fixture.savedReply.text = 'Saved before terminal intent';
    await act(async () => { await fixture.client.refetchQueries({ queryKey: queryKeys.plannerRun('parent') }); });
    await act(async () => { await fixture.client.refetchQueries({ queryKey: queryKeys.harnessItems('parent') }); });
    await screen.findByText('Saved before terminal intent');
  }
  // The composer was already committed with an empty card list. A new list
  // must change the event implementation without freezing that initial intent.
  fixture.terminals.push(terminal('arrived'));
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.trackTools('workbench') }); });
  // Query invalidation resolves before its observer notification commits.
  // Wait for the real inventory projection, independently of composer typing.
  await screen.findByRole('button', { name: /^arrived/ });
  await command(input, '/terminal');
  await screen.findByRole('button', { name: 'Hide terminal' });
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('arrived');
  expect(fixture.posts()).toHaveLength(0);
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  fixture.terminals.length = 0;
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.trackTools('workbench') }); });
  await waitFor(() => expect(screen.queryByRole('button', { name: /^arrived/ })).toBeNull());
  await command(input, '/terminal'); await command(input, '/terminal');
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  await screen.findByText('Terminal refused');
  await command(input, '/terminal');
  await waitFor(() => expect(fixture.posts()).toHaveLength(2));
  expect(fixture.posts()[1]?.headers?.['Idempotency-Key']).not.toBe(fixture.posts()[0]?.headers?.['Idempotency-Key']);
  await act(async () => { fixture.releases[1]?.(); await Promise.resolve(); });
  await screen.findByText('Connecting…');
});

it('deduplicates pending commands and retains the host when hidden', async () => {
  const fixture = setupWorkbench({ defer: true });
  const entry = await terminalCommandInput();
  expect(screen.getByRole('button', { name: 'Terminals' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByRole('region', { name: 'Conversations' }).contains(entry)).toBe(false);
  await openTerminalCommand(); await openTerminalCommand();
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  await screen.findByText('Connecting…');
  const hide = screen.getByRole('button', { name: 'Hide terminal' });
  expect(hide.textContent).toBe('');
  expect(hide.querySelector('svg')?.classList.contains('lucide-panel-right')).toBe(true);
  const dock = document.querySelector('[data-nc-terminal-pane]');
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  expect(document.querySelector('[data-nc-terminal-pane]')).toBe(dock);
  await openTerminalCommand();
  expect(document.querySelector('[data-nc-terminal-pane]')).toBe(dock);
  expect(fixture.posts()).toHaveLength(1);
  expect(fixture.requests.some(request => request.method === 'DELETE')).toBe(false);
});

it('retries an unknown response with the original key and first body despite a theme change', async () => {
  const fixture = setupWorkbench({ lost: true });
  await openTerminalCommand();
  await screen.findByRole('alert');
  document.documentElement.dataset.theme = 'light';
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Connecting…');
  const posts = fixture.posts();
  expect(posts).toHaveLength(2);
  expect(posts[0]?.headers?.['Idempotency-Key']).toBeTruthy();
  expect(posts[1]?.headers).toEqual(posts[0]?.headers);
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  expect((posts[0]?.body as { cwd?: unknown }).cwd).toBeUndefined();
});

it('accepts /terminal in an empty draft and refuses arguments without sending', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('existing')] });
  await userEvent.click(await screen.findByRole('button', { name: /^New conversation$/u }));
  const input = await screen.findByRole('combobox', { name: 'Message' });
  // Astryx uses a contenteditable editor, so use its native input boundary.
  input.textContent = '/terminal echo unsafe'; fireEvent.input(input);
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  await screen.findByText('Use /terminal without arguments. Shell commands are entered in the terminal.');
  await waitFor(() => expect(input.textContent).toContain('/terminal echo unsafe'));
  input.textContent = '/terminal'; fireEvent.input(input); fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  await screen.findByRole('button', { name: 'Hide terminal' });
  expect(fixture.posts()).toHaveLength(0);
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('existing');
});

it('switches between retained terminals without creating a replacement', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second')] });
  await openTerminalCommand();
  await userEvent.click(within(screen.getByRole('region', { name: 'Terminals' })).getByRole('button', { name: /^second/ }));
  expect(document.querySelectorAll('[data-nc-terminal-pane]')).toHaveLength(2);
  await userEvent.click(within(document.querySelector('[data-nc-terminal-pane]:not([hidden])') as HTMLElement).getByRole('button', { name: /^Terminal actions for / }));
  await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete terminal / }));
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toHaveLength(0);
  expect(screen.getByRole('dialog', { name: 'Delete this terminal?' })).toBeTruthy();
  expect(fixture.posts()).toHaveLength(0);
});

it('does not reopen a hidden view or steal changed focus on late completion', async () => {
  const fixture = setupWorkbench({ defer: true });
  const entry = await terminalCommandInput();
  await openTerminalCommand();
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  entry.focus();
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  expect(document.activeElement).toBe(entry);
  expect(screen.queryByRole('button', { name: 'Hide terminal' })).toBeNull();
  expect(fixture.router.state.location.search).not.toHaveProperty('card');
});

it('creates within the resolved daily Track rather than a global or guessed scope', async () => {
  const fixture = setupWorkbench({ daily: true });
  await openTerminalCommand();
  await screen.findByText('Connecting…');
  expect(fixture.posts()[0]?.path).toBe('/api/v1/tracks/workbench/terminals');
});

it('leaves a different Track view and its focus untouched when creation completes after navigation', async () => {
  const fixture = setupWorkbench({ defer: true });
  await userEvent.click(await screen.findByRole('button', { name: /^New conversation$/u }));
  const input = await screen.findByRole('combobox', { name: 'Message' });
  input.textContent = '/terminal'; fireEvent.input(input); fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'other' } }); });
  await screen.findAllByText('Other track');
  const destination = await terminalCommandInput();
  destination.focus();
  const location = fixture.router.state.location.href;
  const active = document.activeElement;
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  expect(fixture.router.state.location.href).toBe(location);
  expect(document.activeElement).toBe(active);
  expect(screen.queryByRole('button', { name: 'Hide terminal' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: /^New conversation$/u }));
  const current = await screen.findByRole('combobox', { name: 'Message' });
  current.textContent = '/terminal'; fireEvent.input(current); fireEvent.keyDown(current, { key: 'Enter', code: 'Enter' });
  await screen.findByText('Connecting…');
  expect(fixture.posts().map(post => post.path)).toEqual(['/api/v1/tracks/workbench/terminals', '/api/v1/tracks/other/terminals']);
});

it('opens a desktop terminal bookmark in the companion', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second')] });
  await terminalCommandInput();
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'workbench' }, search: { card: 'second' } }); });
  await screen.findByRole('button', { name: 'Hide terminal' });
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('second');
  expect(fixture.posts()).toHaveLength(0);
  expect(fixture.router.state.location.search).toHaveProperty('card', 'second');
});

it('creates an extra terminal only on explicit New, and never overrides a newer selection', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first')], defer: true });
  await openTerminalCommand();
  await userEvent.click(screen.getByRole('button', { name: 'New terminal' }));
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await userEvent.click(within(screen.getByRole('region', { name: 'Terminals' })).getByRole('button', { name: /^first/ }));
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('first');
  expect(fixture.terminals).toHaveLength(2);
  expect(fixture.posts()).toHaveLength(1);
});

it('deletes only after confirmation, removes the inventory row and selects an existing survivor', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second')] });
  await openTerminalCommand();
  await userEvent.click(within(screen.getByRole('region', { name: 'Terminals' })).getByRole('button', { name: /^second/ }));
  await userEvent.click(within(document.querySelector('[data-nc-terminal-pane]:not([hidden])') as HTMLElement).getByRole('button', { name: /^Terminal actions for / }));
  await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete terminal / }));
  const dialog = screen.getByRole('dialog', { name: 'Delete this terminal?' });
  await userEvent.click((await import('@testing-library/react')).within(dialog).getByRole('button', { name: 'Delete terminal' }));
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Terminals' })).queryByRole('button', { name: /^second/ })).toBeNull());
  expect(fixture.requests.filter(request => request.method === 'DELETE').map(request => request.path)).toEqual(['/api/v1/tracks/workbench/terminals/second']);
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('first');
  expect(fixture.posts()).toHaveLength(0);
});

it('rejoins a pending intent after leaving and returning to the Track', async () => {
  const fixture = setupWorkbench({ defer: true });
  await openTerminalCommand();
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'other' } }); });
  await screen.findAllByText('Other track');
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'workbench' } }); });
  await openTerminalCommand();
  expect(fixture.posts()).toHaveLength(1);
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  await screen.findByText('Connecting…');
  expect(fixture.posts()).toHaveLength(1);
});

it('keeps the first unknown request across route reentry even when the list now contains its card', async () => {
  const fixture = setupWorkbench({ lost: true });
  await openTerminalCommand();
  await screen.findByRole('alert');
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'other' } }); });
  await screen.findAllByText('Other track');
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'workbench' } }); });
  await openTerminalCommand();
  await screen.findByText('Connecting…');
  expect(fixture.posts()).toHaveLength(2);
  expect(fixture.posts()[1]?.headers).toEqual(fixture.posts()[0]?.headers);
  expect(fixture.posts()[1]?.body).toEqual(fixture.posts()[0]?.body);
});


it.each(['success', 'definite', 'unknown'] as const)('settles %s in a returned owner before reveal without another subscription', async outcome => {
  const fixture = setupWorkbench({ defer: true, failure: outcome === 'success' ? null : outcome });
  await openTerminalCommand();
  await waitFor(() => expect(fixture.posts()).toHaveLength(1));
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'other' } }); });
  await screen.findAllByText('Other track');
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'workbench' } }); });
  const entry = await terminalCommandInput();
  entry.focus();
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  await waitFor(() => expect(screen.queryByText('Creating terminal…')).toBeNull());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'New terminal' }).disabled).toBe(false);
  expect(document.activeElement).toBe(entry);
  expect(screen.queryByRole('button', { name: 'Hide terminal' })).toBeNull();
  expect(fixture.posts()).toHaveLength(1);
  document.documentElement.dataset.theme = 'light';
  await openTerminalCommand();
  if (outcome === 'success') {
    expect(fixture.posts()).toHaveLength(1);
  } else {
    await waitFor(() => expect(fixture.posts()).toHaveLength(2));
    expect(fixture.posts()[1]?.headers?.['Idempotency-Key'] === fixture.posts()[0]?.headers?.['Idempotency-Key']).toBe(outcome === 'unknown');
    if (outcome === 'unknown') expect(fixture.posts()[1]?.body).toEqual(fixture.posts()[0]?.body);
    await act(async () => { fixture.releases[1]?.(); await Promise.resolve(); });
  }
  await waitFor(() => expect(screen.queryByText('Creating terminal…')).toBeNull());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'New terminal' }).disabled).toBe(false);
});

it('retains each unvisited deletion fallback lazily through hide and repeated list changes', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second'), terminal('third')] });
  await terminalCommandInput();
  await openTerminalCommand();
  for (const [deleted, survivor] of [['first', 'second'], ['second', 'third']] as const) {
    await userEvent.click(within(document.querySelector('[data-nc-terminal-pane]:not([hidden])') as HTMLElement).getByRole('button', { name: /^Terminal actions for / }));
    await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete terminal / }));
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Delete this terminal?' })).getByRole('button', { name: 'Delete terminal' }));
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Terminals' })).queryByRole('button', { name: new RegExp(`^${deleted}`) })).toBeNull());
    const findDock = () => [...document.querySelectorAll<HTMLElement>('[data-nc-terminal-pane]')].find(node => node.dataset.ncTerminalPane === survivor) ?? null;
    const dock = findDock();
    expect(dock).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
    expect(findDock()).toBe(dock);
    await openTerminalCommand();
  }
  expect(fixture.posts()).toHaveLength(0);
});


it('retains visible list-refresh fallbacks without attaching hidden unvisited terminals', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second'), terminal('third')] });
  await terminalCommandInput();
  await openTerminalCommand();
  fixture.terminals.splice(0, 1);
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.trackTools('workbench') }); });
  await waitFor(() => expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('second'));
  const second = document.querySelector('[data-nc-terminal-pane="second"]');
  expect(second).not.toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  expect(document.querySelector('[data-nc-terminal-pane="second"]')).toBe(second);
  fixture.terminals.splice(0, 1);
  await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.trackTools('workbench') }); });
  await waitFor(() => expect(document.querySelector('[data-nc-terminal-pane="second"]')).toBeNull());
  expect(document.querySelector('[data-nc-terminal-pane="third"]')).toBeNull();
  await openTerminalCommand();
  const third = document.querySelector('[data-nc-terminal-pane="third"]');
  expect(third).not.toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  expect(document.querySelector('[data-nc-terminal-pane="third"]')).toBe(third);
  expect(fixture.posts()).toHaveLength(0);
});


it('keeps the Track conversation final frame during desktop close', async () => {
  setupWorkbench();
  fireEvent.click(await screen.findByRole('button', { name: /^New conversation$/u }));
  const drawer = await screen.findByRole('complementary', { name: 'Untitled' });
  const heading = within(drawer).getByRole('heading', { name: 'Untitled' });
  const body = drawer.querySelector('[data-nc-drawer-scroll]');
  expect(body?.textContent).toBe('');
  fireEvent.click(screen.getByRole('button', { name: /^Close conversation$/u }));
  expect(drawer.hasAttribute('data-nc-drawer')).toBe(true);
  expect(drawer.hidden).toBe(false);
  expect(drawer.querySelector('[data-nc-drawer-scroll]')).toBe(body);
  expect(body?.textContent).toBe('');
  expect(drawer.contains(heading)).toBe(true);
  expect(heading.textContent).toBe('Untitled');
  expect(drawer.hasAttribute('inert')).toBe(true);
  expect(drawer.getAttribute('aria-hidden')).toBe('true');
  expect(screen.queryByRole('complementary', { name: 'Untitled' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Untitled' })).toBeNull();
});


it.each(['running', 'exited'] as const)('cold-opens a %s terminal from its URL while secondary reads are held', async status => {
  let release!: () => void;
  const secondaryReads = new Promise<void>(resolve => { release = resolve; });
  const fixture = setupWorkbench({ initialCard: 'cold', secondaryReads, terminals: [terminal('cold', { status })] });
  try {
    await screen.findByText(status === 'exited' ? 'Session exited.' : 'Connecting…');
    expect(fixture.router.state.location.search).toHaveProperty('card', 'cold');
    expect(fixture.requests.some(request => request.path === '/api/v1/tracks/workbench/sessions')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
    await waitFor(() => expect(fixture.router.state.location.search).not.toHaveProperty('card'));
    await act(async () => { release(); await Promise.resolve(); });
    expect(screen.queryByRole('button', { name: 'Hide terminal' })).toBeNull();
    expect(document.querySelector('[data-nc-terminal-pane]')).not.toBeNull();
  } finally { release(); }
});

it('paints one Chat-owned header matching Conversation header controls', async () => {
  setupWorkbench({ terminals: [terminal('shell')] });
  await userEvent.click(await screen.findByRole('button', { name: 'Conversation Main discussion' }));
  await openTerminalCommand();
  const workbench = document.querySelector('[data-nc-terminal-workbench]')!;
  const chatHeader = screen.getByRole('complementary', { name: 'Main discussion' }).querySelector('header')!;
  const headers = workbench.querySelectorAll('header');
  expect(headers).toHaveLength(1);
  expect(headers[0].className).toBe(chatHeader.className);
  expect(within(headers[0]).getByRole('heading', { name: 'shell' })).toBeTruthy();
  expect(workbench.querySelector('select')).toBeNull();
  expect(workbench.textContent).not.toContain('New terminal');
  expect(workbench.textContent).not.toContain('Delete terminal');
  expect(within(headers[0]).getByRole('button', { name: 'Switch terminal' })).toBeTruthy();
  expect(within(headers[0]).getByRole('button', { name: 'Terminal actions for shell' })).toBeTruthy();
  expect(within(headers[0]).getByRole('button', { name: 'Hide terminal' })).toBeTruthy();
});


it('includes agent-owned terminals in the inventory and reuses them for /terminal', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('agent-shell', { sessionId: 'ses_agent' })] });
  const inventory = await screen.findByRole('region', { name: 'Terminals' });
  expect(await within(inventory).findByRole('button', { name: /^agent-shell/ })).toBeTruthy();
  await openTerminalCommand();
  await screen.findByRole('heading', { name: 'agent-shell' });
  expect(fixture.posts()).toHaveLength(0);
});
