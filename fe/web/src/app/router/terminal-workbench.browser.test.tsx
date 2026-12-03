import '../../styles/entry.css';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { commands, page, userEvent } from 'vitest/browser';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { openTerminalCommand, setupWorkbench, terminal as terminalFixture } from './terminal-workbench-fixture.tsx';
import { workbenchSockets } from '../../features/track/workbench/socket-fixture.ts';

beforeAll(async () => { await import('../../systems/terminal/xterm-view.tsx'); });
afterEach(async () => { cleanup(); document.getElementById('root')?.remove(); vi.unstubAllGlobals(); delete document.documentElement.dataset.theme; await commands.emulateReducedMotion(false); });

async function runTerminalCommand(field: ReturnType<typeof page.getByRole>) {
  await field.fill('/terminal');
  await expect.element(page.getByRole('option', { name: /^terminal\b/ })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(field).toHaveAttribute('aria-expanded', 'false');
  await userEvent.keyboard('{Enter}');
}

it('opens below the conversation, retains real xterm through hide and reopen, and preserves shell keys', async () => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const card = terminalFixture('shell');
  const fixture = setupWorkbench({ terminals: [card] });
  await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
  const main = page.getByRole('complementary', { name: 'Main discussion' });
  const field = main.getByRole('combobox', { name: 'Message' });
  await runTerminalCommand(field);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  const textarea = document.querySelector<HTMLTextAreaElement>('[data-nc-terminal-input]')!;
  await waitFor(() => expect(document.activeElement).toBe(textarea));
  expect(screen.getByRole('textbox', { name: 'Terminal input' })).toBe(textarea);
  const terminal = document.querySelector('[data-nc-terminal-workbench]')!;
  expect(terminal.getBoundingClientRect().top).toBeGreaterThan(main.element().getBoundingClientRect().top);
  expect(textarea.closest('[data-nc-terminal-viewport]')!.getBoundingClientRect().height).toBeGreaterThan(80);
  expect(sockets[0].sent.filter(frame => frame[0] === 0x01)).toHaveLength(0);
  await userEvent.keyboard('echo test');
  await userEvent.keyboard('{Escape}{Control>}c{/Control}');
  expect(screen.getByRole('button', { name: 'Hide terminal' })).toBeTruthy();
  expect(sockets[0].sent.some(frame => frame[0] === 0x01)).toBe(true);
  const inputBytes = sockets[0].sent.flatMap(frame => frame[0] === 0x01 ? [...frame.subarray(1)] : []);
  expect(inputBytes).toContain(27);
  expect(inputBytes).toContain(3);
  expect(fixture.requests.some(request => request.path.endsWith('/control'))).toBe(false);
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(document.activeElement).not.toBe(textarea);
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(textarea);
  const reportShortcut = new KeyboardEvent('keydown', { key: '/', metaKey: true, cancelable: true });
  window.dispatchEvent(reportShortcut);
  expect(reportShortcut.defaultPrevented).toBe(false);
  await expect.element(main).toBeVisible();
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(textarea);
  expect(sockets[0].readyState).toBe(1);
  await userEvent.keyboard('{Control>}/{/Control}');
  const centered = page.getByRole('region', { name: 'Main discussion', exact: true });
  await runTerminalCommand(centered.getByRole('combobox', { name: 'Message' }));
  await expect.element(main).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus();
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(textarea);
  expect(sockets).toHaveLength(1);
  expect(fixture.posts()).toHaveLength(0);
});

it('keeps exited output attached and reopens the same existing card without creating', async () => {
  await page.viewport(1280, 800);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const fixture = setupWorkbench({ terminals: [terminalFixture('finished')] });
  await page.getByRole('button', { name: /^finished/ }).click();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => { sockets[0].open(); sockets[0].exit(0); });
  await expect.element(page.getByText('Session exited.')).toBeVisible();
  const input = document.querySelector('[data-nc-terminal-input]');
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  await page.getByRole('button', { name: /^finished/ }).click();
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(input);
  expect(fixture.posts()).toHaveLength(0);
  fireEvent.keyDown(input!, { key: 'Escape' });
  expect(screen.getByRole('button', { name: 'Hide terminal' })).toBeTruthy();
});

it('retains an unvisited survivor and its socket after Hide terminal', async () => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const fixture = setupWorkbench({ terminals: ['first', 'second'].map(id => (terminalFixture(id))) });
  await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
  const field = page.getByRole('complementary', { name: 'Main discussion' }).getByRole('combobox', { name: 'Message' });
  await runTerminalCommand(field);
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  await page.getByRole('button', { name: 'Terminal actions for first', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete terminal first', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete this terminal?' }).getByRole('button', { name: 'Delete terminal', exact: true }).click();
  await waitFor(() => expect(sockets).toHaveLength(2));
  act(() => sockets[1].open());
  const dock = document.querySelector('[data-nc-terminal-pane="second"]');
  const input = dock?.querySelector('[data-nc-terminal-input]');
  expect(input).toBeTruthy();
  await page.getByRole('button', { name: 'Hide terminal', exact: true }).click();
  expect(document.querySelector('[data-nc-terminal-pane="second"]')).toBe(dock);
  expect(dock?.querySelector('[data-nc-terminal-input]')).toBe(input);
  expect(sockets[1].readyState).toBe(1);
  await runTerminalCommand(field);
  expect(sockets).toHaveLength(2);
  expect(fixture.posts()).toHaveLength(0);
});


it('keeps the final conversation frame through exit, removes its DOM, and transfers one body to the native sheet', async () => {
  await page.viewport(1512, 950);
  setupWorkbench();
  await page.getByRole('button', { name: /^New conversation$/u }).click();
  const drawer = screen.getByRole('complementary', { name: 'Untitled' });
  await waitFor(() => expect(drawer.getAnimations()).toHaveLength(0));
  const body = drawer.querySelector('[data-nc-drawer-scroll]');
  expect(body?.textContent).toBe('');
  fireEvent.click(screen.getByRole('button', { name: /^Close conversation$/u }));
  expect(drawer.hasAttribute('data-nc-drawer')).toBe(true);
  expect(drawer.querySelector('[data-nc-drawer-scroll]')).toBe(body);
  expect(body?.textContent).toBe('');
  expect(drawer.querySelector('h2')?.textContent).toBe('Untitled');
  await waitFor(() => expect(drawer.isConnected).toBe(false));
  expect(document.querySelector('[data-nc-drawer]')).toBeNull();
  expect(document.querySelector('[data-nc-drawer-scroll]')).toBeNull();
  await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
  await expect.element(page.getByRole('complementary', { name: 'Main discussion' })).toBeVisible();
  await page.viewport(390, 844);
  await expect.element(page.getByRole('dialog')).toBeVisible();
  await waitFor(() => expect(document.querySelectorAll('[data-nc-drawer-scroll]')).toHaveLength(1));
  expect(document.querySelectorAll('#conversation-parent')).toHaveLength(1);
  expect(document.querySelector('[data-nc-drawer-scroll]')?.closest('dialog')).not.toBeNull();
  await page.viewport(1512, 950);
  await expect.element(page.getByRole('complementary', { name: 'Main discussion' })).toBeVisible();
  await waitFor(() => expect(document.querySelectorAll('[data-nc-drawer-scroll]')).toHaveLength(1));
});


it.each([['light', false], ['dark', true]] as const)('keeps the empty Workbench reachable by keyboard in %s (reduced motion: %s)', async (theme, reduced) => {
  await page.viewport(1280, 800);
  document.documentElement.dataset.theme = theme;
  await commands.emulateReducedMotion(reduced);
  const fixture = setupWorkbench();
  const region = page.getByRole('region', { name: 'Terminals', exact: true });
  await expect.element(region).toBeVisible();
  const disclosure = region.getByRole('button', { name: 'Terminals', exact: true });
  await expect.element(disclosure).toHaveAttribute('aria-expanded', 'false');
  act(() => (disclosure.element() as HTMLButtonElement).focus());
  await userEvent.keyboard('{Enter}');
  await expect.element(region.getByText('No terminals yet')).toBeVisible();
  const entry = region.getByRole('button', { name: 'New terminal' });
  expect(page.getByRole('region', { name: 'Conversations', exact: true }).element().contains(entry.element())).toBe(false);
  act(() => (entry.element() as HTMLButtonElement).focus());
  await userEvent.keyboard('{Enter}');
  const hide = page.getByRole('button', { name: 'Hide terminal' });
  await expect.element(hide).toBeVisible();
  expect(hide.element().textContent).toBe('');
  expect(hide.element().querySelector('svg')?.classList.contains('lucide-panel-right')).toBe(true);
  expect(hide.element().getAttribute('title')).toBe('Hide terminal');
  const header = hide.element().closest('header')!;
  expect(header.lastElementChild).toBe(hide.element());
  const bounds = hide.element().getBoundingClientRect();
  expect(bounds.width).toBeGreaterThanOrEqual(28);
  expect(bounds.right).toBeGreaterThan(header.getBoundingClientRect().right - 24);
  act(() => (hide.element() as HTMLButtonElement).focus());
  await userEvent.keyboard(' ');
  await expect.element(entry).toBeVisible();
  expect(document.activeElement).toBe(entry.element());
  expect(fixture.posts()).toHaveLength(1);
  expect(fixture.requests.some(request => request.method === 'DELETE')).toBe(false);
});

it.each([false, true])('resizes the independent terminal entry and preserves Chat width after Chat closes with reduced motion %s', async reduced => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  setupWorkbench({ terminals: [terminalFixture('resize')] });
  await page.getByRole('button', { name: /^resize/ }).click();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  const terminal = document.querySelector<HTMLElement>('[data-nc-terminal-workbench]')!;
  const width = () => terminal.getBoundingClientRect().width;
  const edge = page.getByRole('separator', { name: 'Resize conversation' });
  await expect.element(edge).toBeVisible();
  expect(document.querySelectorAll('[role="separator"][aria-label="Resize conversation"]')).toHaveLength(1);
  (edge.element() as HTMLElement).focus();
  await userEvent.keyboard('{Home}');
  await commands.emulateReducedMotion(reduced);
  const before = width();
  for (const [key, delta] of [['ArrowLeft', 16], ['ArrowLeft', 32], ['ArrowRight', 16]] as const) {
    await userEvent.keyboard(`{${key}}`);
    expect(width()).toBeCloseTo(before + delta, 0);
  }
  await userEvent.keyboard('{Home}');
  expect(width()).toBeCloseTo(before, 0);
  const box = edge.element().getBoundingClientRect();
  const main = terminal.closest('main')!;
  const region = main.getBoundingClientRect();
  await userEvent.dragAndDrop(edge.element(), main, {
    sourcePosition: { x: box.width / 2, y: box.height / 2 },
    targetPosition: { x: box.left + box.width / 2 - 96 - region.left, y: box.top + box.height / 2 - region.top },
    force: true, steps: 6,
  });
  await expect.poll(width).toBeCloseTo(before + 96, 0);
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
  const chat = page.getByRole('complementary', { name: 'Main discussion' });
  await expect.poll(() => chat.element().getAnimations().length).toBe(0);
  (edge.element() as HTMLElement).focus();
  const field = chat.getByRole('combobox', { name: 'Message' });
  await runTerminalCommand(field);
  (edge.element() as HTMLElement).focus();
  const shared = width();
  await userEvent.keyboard('{ArrowLeft}');
  await expect.poll(width).toBeCloseTo(shared + 16, 0);
  expect(chat.element().getBoundingClientRect().width).toBeCloseTo(width(), 0);
  const resized = width();
  await chat.getByRole('button', { name: 'Close conversation' }).click();
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Main discussion' })).toBeNull());
  expect(width()).toBeCloseTo(resized, 0);
  expect(document.querySelectorAll('[role="separator"][aria-label="Resize conversation"]')).toHaveLength(1);
  // Hide is an immediate action even while the inaccessible Chat paint exits.
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  expect(screen.queryByRole('separator', { name: 'Resize conversation' })).toBeNull();
  expect(sockets[0].readyState).toBe(1);
  // The host marker belongs to retained paint; the last input edge is already gone.
  await expect.poll(() => document.querySelector('[data-nc-drawer-resizable]')).toBeNull();
});

it.each(['light', 'dark'] as const)('shares the Chat header geometry and exposes terminal actions in %s', async theme => {
  await page.viewport(1512, 950);
  document.documentElement.dataset.theme = theme;
  const fixture = setupWorkbench({ terminals: [terminalFixture('shell')] });
  await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
  const field = page.getByRole('complementary', { name: 'Main discussion' }).getByRole('combobox', { name: 'Message' });
  await runTerminalCommand(field);
  const chat = screen.getByRole('complementary', { name: 'Main discussion' });
  await screen.findByRole('button', { name: 'Hide terminal' });
  const dock = document.querySelector('[data-nc-terminal-pane]')!;
  const header = dock.querySelector('header')!;
  const chatHeader = chat.querySelector('header')!;
  expect(header.className).toBe(chatHeader.className);
  const recipe = (node: Element) => {
    const style = getComputedStyle(node);
    return [style.font, style.letterSpacing, style.padding, style.backgroundColor, style.borderBottom, style.gap];
  };
  expect(recipe(header)).toEqual(recipe(chatHeader));
  expect(recipe(header.querySelector('h2')!)).toEqual(recipe(chatHeader.querySelector('h2')!));
  expect(header.getBoundingClientRect().height).toBe(chatHeader.getBoundingClientRect().height);
  const hide = page.getByRole('button', { name: 'Hide terminal' });
  const actions = page.getByRole('button', { name: 'Terminal actions for shell', exact: true });
  const chatHide = chatHeader.querySelector('button[aria-label="Close conversation"]')!;
  expect(recipe(hide.element())).toEqual(recipe(chatHide));
  expect(header.querySelector('h2')!.getBoundingClientRect().left - header.getBoundingClientRect().left)
    .toBe(chatHeader.firstElementChild!.getBoundingClientRect().left - chatHeader.getBoundingClientRect().left);
  expect(header.getBoundingClientRect().right - hide.element().getBoundingClientRect().right)
    .toBe(chatHeader.getBoundingClientRect().right - chatHide.getBoundingClientRect().right);
  await actions.click();
  await page.getByRole('menuitem', { name: 'Delete terminal shell', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this terminal?' });
  await expect.element(dialog).toBeVisible();
  expect(fixture.requests.some(request => request.method === 'DELETE')).toBe(false);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(fixture.posts()).toHaveLength(0);
});

it('creates from New terminal and switches via the header switcher during a pending create', async () => {
  await page.viewport(1512, 950);
  const fixture = setupWorkbench({ terminals: [terminalFixture('first')], defer: true });
  const inventory = page.getByRole('region', { name: 'Terminals', exact: true });
  await inventory.getByRole('button', { name: 'New terminal', exact: true }).click();
  await expect.element(page.getByText('Creating terminal…')).toBeVisible();
  expect(fixture.posts()).toHaveLength(1);
  // Opening Terminal retracts the Report sheet and hides the right panel, just like Conversation.
  await expect.poll(() => getComputedStyle(document.querySelector('[data-nc-panel]')!).visibility).toBe('hidden');
  await page.getByRole('button', { name: 'Switch terminal' }).click();
  await page.getByRole('button', { name: 'first', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'first', exact: true })).toBeVisible();
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('first');
  await page.getByRole('button', { name: 'Switch terminal, 2 terminals' }).click();
  await page.getByRole('button', { name: 'terminal-1', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'terminal-1', exact: true })).toBeVisible();
  expect(fixture.posts()).toHaveLength(1);
});

it('hands keyboard focus from New terminal to the created terminal and returns it on hide', async () => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const fixture = setupWorkbench({ defer: true, createdTerminalId: 'created-pty' });
  const tools = page.getByRole('region', { name: 'Terminals', exact: true }).getByRole('button', { name: 'New terminal', exact: true });
  await expect.element(tools).toBeVisible();
  act(() => (tools.element() as HTMLElement).focus());
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('Creating terminal…')).toBeVisible();
  await act(async () => { fixture.releases[0]?.(); await Promise.resolve(); });
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  const input = document.querySelector('[data-nc-terminal-input]');
  await waitFor(() => expect(document.activeElement).toBe(input));
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  await expect.element(tools).toBeVisible();
  await waitFor(() => expect(document.activeElement).toBe(tools.element()));
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(input);
  expect(sockets[0].readyState).toBe(1);
  expect(fixture.posts()).toHaveLength(1);
  expect(fixture.requests.some(request => request.method === 'DELETE')).toBe(false);
});


it('folds the current Track Workbench without losing its terminal entry or command access', async () => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  setupWorkbench({ terminals: [terminalFixture('shell')] });
  await expect.element(page.getByRole('region', { name: 'Terminals', exact: true })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Terminal workbench' })).toBeNull();
  const group = document.querySelector<HTMLElement>('[data-nc-desktop-panel] [data-nc-module="cards"]')!;
  const disclosure = group.querySelector<HTMLButtonElement>('button[aria-expanded][aria-controls]')!;
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  const entry = group.querySelector('[data-nc-row="tool:shell"]')!;
  await page.elementLocator(disclosure).click();
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  expect(entry.isConnected).toBe(false);
  expect(group.querySelector('[data-nc-row="tool:shell"]')).toBeNull();
  await openTerminalCommand();
  await waitFor(() => expect(sockets).toHaveLength(1));
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  expect(document.querySelector('[data-nc-terminal-workbench]')?.hasAttribute('hidden')).toBe(false);
  expect(sockets).toHaveLength(1);
  await page.getByRole('button', { name: 'Hide terminal' }).click();
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await page.elementLocator(disclosure).click();
  expect(group.querySelector('[data-nc-row="tool:shell"]')).not.toBeNull();
  expect(sockets).toHaveLength(1);
});


for (const theme of ['light', 'dark'] as const) {
  it(`matches the /terminal outer frame to conversation chrome in ${theme} theme`, async () => {
    await page.viewport(1512, 950);
    setupWorkbench({ terminals: [terminalFixture('shell')] });
    await page.getByRole('button', { name: 'Conversation Main discussion' }).click();
    document.documentElement.dataset.theme = theme;
    const main = page.getByRole('complementary', { name: 'Main discussion' });
    const field = main.getByRole('combobox', { name: 'Message' });
    await runTerminalCommand(field);
    const outer = await screen.findByRole('region', { name: 'Track workbench' });
    await waitFor(() => expect(outer.querySelector('[data-nc-terminal-pane]')).not.toBeNull());
    const terminal = outer.querySelector('[data-nc-terminal-pane]')!;
    const expected = getComputedStyle(main.element());
    const actual = getComputedStyle(outer);
    expect(expected.boxShadow).not.toBe('none');
    expect(actual.borderRadius).toBe(expected.borderRadius);
    expect(actual.boxShadow).toBe(expected.boxShadow);
    expect(actual.overflow).toBe('hidden');
    await page.screenshot({ path: `../../../../test-results/terminal-command-frame-${theme}.png` });

    await page.getByRole('button', { name: 'Hide terminal', exact: true }).click();
    await expect.poll(() => outer.checkVisibility()).toBe(false);
    await runTerminalCommand(field);
    expect(outer.querySelector('[data-nc-terminal-pane]')).toBe(terminal);
    expect(getComputedStyle(outer).boxShadow).toBe(expected.boxShadow);
    expect(getComputedStyle(outer).overflow).toBe('hidden');
  });
}

it('cold-opens the requested terminal after the tools inventory arrives', async () => {
  await page.viewport(1512, 950);
  let release!: () => void;
  const toolsRead = new Promise<void>(resolve => { release = resolve; });
  const fixture = setupWorkbench({ initialCard: 'cold', toolsRead,
    terminals: [terminalFixture('cold')] });
  await expect.element(page.getByRole('region', { name: 'Terminals' })).toBeVisible();
  expect(fixture.router.state.location.search).toHaveProperty('card', 'cold');
  await act(async () => { release(); await toolsRead; });
  await expect.element(page.getByRole('button', { name: 'Hide terminal' })).toBeVisible();
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('cold');
  expect(fixture.router.state.location.search).toHaveProperty('card', 'cold');
  expect(fixture.posts()).toEqual([]);
});

it('retracts Report sheet identically for solo Terminal and stacks cleanly with Conversation', async () => {
  await page.viewport(1512, 950);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  setupWorkbench({ terminals: [terminalFixture('shell')] });
  const shellRow = page.getByRole('button', { name: /^shell/ });
  await expect.element(shellRow).toBeVisible();
  const main = document.querySelector<HTMLElement>('main')!;
  const trackPage = document.querySelector<HTMLElement>('[data-nc-track-page]')!;
  const fullReportWidth = trackPage.getBoundingClientRect().width;

  // 1. Open Terminal solo: Report paper retracts smoothly and sits side-by-side with 8px gap.
  await shellRow.click();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  const terminalCard = page.getByRole('region', { name: 'Track workbench' }).element();
  await expect.poll(() => Number.parseFloat(getComputedStyle(main).getPropertyValue('--nc-panel-open'))).toBeCloseTo(1, 2);
  expect(trackPage.getBoundingClientRect().width).toBeLessThan(fullReportWidth - 200);
  expect(getComputedStyle(document.querySelector('[data-nc-panel]')!).visibility).toBe('hidden');
  expect(terminalCard.getBoundingClientRect().left - trackPage.getBoundingClientRect().right).toBeCloseTo(8, 0);

  // 2. Open Conversation from solo Terminal's menu -> vertical 2-sheet stack with 8px gap.
  // Vertical split spring freezes intermediate PTY resizes and flushes exactly one resize frame on settle.
  await page.getByRole('button', { name: 'Terminal actions for shell', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Open conversation', exact: true }).click();
  const chatCard = page.getByRole('complementary', { name: 'Main discussion' }).element();
  const splitSeparator = page.getByRole('separator', { name: 'Resize panel split' });
  await expect.element(splitSeparator).toBeVisible();
  await expect.poll(() => terminalCard.getBoundingClientRect().top - chatCard.getBoundingClientRect().bottom).toBeCloseTo(8, 0);
  await expect.poll(() => sockets[0].sent.filter(frame => frame[0] === 0x02).length).toBe(2);
  // Headers stay focused on switching, menu, and close (no collapse chevrons).
  expect(within(chatCard as HTMLElement).queryByRole('button', { name: /Collapse/ })).toBeNull();
  expect(within(terminalCard as HTMLElement).queryByRole('button', { name: /Collapse/ })).toBeNull();

  // 3. Adjust vertical split with keyboard and reset with Home.
  const evenChatHeight = chatCard.getBoundingClientRect().height;
  act(() => (splitSeparator.element() as HTMLElement).focus());
  await userEvent.keyboard('{ArrowDown}{ArrowDown}');
  await expect.poll(() => chatCard.getBoundingClientRect().height).toBeGreaterThan(evenChatHeight + 40);
  await userEvent.keyboard('{Home}');
  await expect.poll(() => Math.abs(chatCard.getBoundingClientRect().height - evenChatHeight)).toBeLessThan(2);

  // 4. Closing Conversation expands Terminal smoothly back to full height without moving Report.
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Main discussion' })).toBeNull());
  await expect.poll(() => terminalCard.getBoundingClientRect().height).toBeGreaterThan(800);
  expect(Number.parseFloat(getComputedStyle(main).getPropertyValue('--nc-panel-open'))).toBeCloseTo(1, 2);

  // 5. Creating another terminal from inside the header preserves the original Report opener on Hide.
  await page.getByRole('button', { name: 'Switch terminal' }).click();
  await page.getByRole('button', { name: 'New terminal', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'terminal-1', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Hide terminal', exact: true }).click();
  await expect.element(shellRow).toBeVisible();
  await waitFor(() => expect(document.activeElement).toBe(shellRow.element()));
});
