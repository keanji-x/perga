import { ChatComposer } from '../../features/chat/thread/public.tsx';
import { composerCommands, conversationCommands } from '../../features/chat/thread/composer-command.ts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { renderCommandFixture } from './composer-command-fixture.tsx';

async function open() {
  await userEvent.click(await screen.findByRole('button', { name: /Conversation Daily Planner conversation/ }));
  const input = await screen.findByRole('combobox', { name: 'Message' });
  await waitFor(() => expect(input.getAttribute('contenteditable')).toBe('true'));
  await screen.findByText('Ready for commands');
  return input;
}
async function type(input: HTMLElement, text: string) {
  input.textContent = text;
  const range = document.createRange();
  range.setStart(input.firstChild!, text.length); range.collapse(true);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  await act(async () => { fireEvent.input(input); await Promise.resolve(); });
}
async function submit(input: HTMLElement, text: string) {
  await type(input, text);
  const send = screen.getByRole('button', { name: 'Send' });
  await waitFor(() => expect(send.matches(':disabled, [aria-disabled="true"]')).toBe(false));
  fireEvent.click(send);
}
afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

it.each([
  ['reopen', { closed: true }, { closed: false }],
  ['close', {}, { closed: true }],
] as const)('typed /%s uses the Track mutation', async (command, options, body) => {
  const fixture = renderCommandFixture(options);
  await submit(await open(), `/${command}`);
  await waitFor(() => expect(fixture.requests.filter(request => request.method === 'PATCH').map(request => request.body)).toEqual([body]));
  expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(0);
});

it.each(['reopen', 'close', 'stop'] as const)('typed unavailable /%s is not sent and retains the draft', async command => {
  const fixture = renderCommandFixture({ closed: command === 'close' });
  const input = await open();
  await type(input, '/');
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
  expect(screen.queryByRole('option', { name: new RegExp(`^${command}`) })).toBeNull();
  await submit(input, `/${command}`);
  await waitFor(() => expect(input.textContent).toBe(`/${command}`));
  expect(screen.getByRole('alert').textContent).toBeTruthy();
  expect(fixture.requests.filter(request => request.method === 'PATCH' || request.path.endsWith('/messages') || request.path.endsWith('/control'))).toHaveLength(0);
});

it.each(['/xxx a question', '/planner'])('sends unregistered %s as ordinary chat text', async text => {
  const fixture = renderCommandFixture();
  await submit(await open(), text);
  await waitFor(() => expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(1));
  expect(fixture.requests.find(request => request.path.endsWith('/messages'))?.body).toMatchObject({ content: text });
});

it('registers /primary with its own icon and no /planner alias', () => {
  const execute = vi.fn();
  const commands = composerCommands({ primary: { execute } });
  expect(commands.find(command => command.name === 'primary')).toMatchObject({
    icon: 'primary', hint: 'Make this the Primary conversation', execute,
  });
  expect(commands.some(command => command.name === 'planner')).toBe(false);
});

it('menu and typed close share the same execution and the page menu refetch fence', async () => {
  const fixture = renderCommandFixture({ staleDetail: true }); const input = await open();
  await type(input, '/cl');
  await userEvent.click(await screen.findByRole('option', { name: /^close/ }));
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(1));
  await submit(input, '/close');
  await waitFor(() => expect(input.textContent).toBe('/close'));
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'Close conversation' }));
  await userEvent.click(screen.getByRole('button', { name: /^Track actions for/ }));
  expect((await screen.findByRole('menuitem', { name: 'Close' })).getAttribute('aria-disabled')).toBe('true');
});

it('shows registry order and filters by command-name prefix', async () => {
  renderCommandFixture(); const input = await open();
  await type(input, '/');
  await waitFor(() => expect(screen.getAllByRole('option').map(option => option.querySelectorAll('span')[1]?.textContent))
    .toEqual(['reset', 'new', 'side', 'compact', 'mem', 'terminal', 'open', 'close']));
  await type(input, '/cl');
  await waitFor(() => expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['closeClose this Track']));
});

it.each([
  ['/mem', 'auto', undefined, undefined],
  ['/mem global release checklist', 'global', 'release checklist', undefined],
  ['/mem release checklist', 'auto', 'release checklist', undefined],
  ['/mem area release checklist', 'area', 'release checklist', undefined],
  ['/mem area release checklist', 'global', 'release checklist', 'sys_daily'],
] as const)('sends %s as a memory request to the Lead for %s scope', async (command, scope, focus, areaId) => {
  const { requests } = renderCommandFixture({ areaId });
  await submit(await open(), command);
  await waitFor(() => expect(requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(1));
  const message = requests.find(request => request.path === '/api/v1/sessions/daily-planner/messages');
  const content = (message?.body as { content: string }).content;
  expect(content).toContain(`perga_memory propose with scope: "${scope === 'auto' ? 'area' : scope}"`);
  if (scope === 'auto') expect(content).toContain('scope: "global" for cross-project preferences');
  expect(content).toContain('perga_memory list or recall');
  if (focus !== undefined) expect(content).toContain(`Focus: ${focus}`);
  else expect(content).not.toContain('Focus:');
});

it.each([{ areaId: 'sys_memory' }, { shareScope: { trackId: 'daily' } }])(
  'keeps /mem out of an ineligible Lead composer (%j)', async options => {
    renderCommandFixture(options);
    await type(await open(), '/');
    await screen.findByRole('option', { name: /^compact/ });
    expect(screen.queryByRole('option', { name: /^mem/ })).toBeNull();
  });

it('directs a closed Track Lead to the conversation header memory button', async () => {
  const { requests } = renderCommandFixture({ closed: true });
  await submit(await open(), '/mem');
  expect((await screen.findByRole('alert')).textContent).toBe('Use Save to memory in the conversation header on closed Tracks.');
  expect(requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(0);
});

it('keeps the v1 running composer read-only and interrupts once through Stop', async () => {
  const fixture = renderCommandFixture({ running: true });
  await userEvent.click(await screen.findByRole('button', { name: /Conversation Daily Planner conversation/ }));
  const input = await screen.findByRole('combobox', { name: 'Message' });
  await waitFor(() => expect(input.getAttribute('contenteditable')).toBe('true'));
  await userEvent.click(await screen.findByRole('button', { name: /^Stop$/ }));
  await waitFor(() => expect(fixture.requests.filter(request => request.path.endsWith('/control'))).toHaveLength(1));
  expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(0);
});

it.each([
  ['reopen', { closed: true }, { closed: false }],
] as const)('menu /%s completes before submit invokes the typed mutation', async (command, options, body) => {
  const fixture = renderCommandFixture(options); const input = await open();
  await type(input, '/');
  await userEvent.click(await screen.findByRole('option', { name: new RegExp(`^${command}`) }));
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(fixture.requests.filter(request => request.method === 'PATCH').map(request => request.body)).toEqual([body]));
  expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(0);
});

it.each([
  ['close', 'Closing the track is unconfirmed.'],
  ['reopen', 'Reopening the track is unconfirmed.'],
] as const)('shows /%s mutation failures in the composer and restores the draft', async (command, message) => {
  renderCommandFixture({ closed: command === 'reopen',
    patch: () => ({ status: 500, statusText: 'Internal Server Error', body: {} }) });
  const input = await open(); await submit(input, `/${command}`);
  await waitFor(() => expect(input.closest('[data-nc-composer]')?.querySelector('[role="alert"]')?.textContent).toContain(message));
  expect(input.textContent).toBe(`/${command}`);
});

it('keeps Track lifecycle commands out of ordinary conversations and new drafts', async () => {
  renderCommandFixture();
  await userEvent.click(await screen.findByRole('button', { name: /Conversation Other conversation/ }));
  let input = await screen.findByRole('combobox', { name: 'Message' }); await type(input, '/');
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
  expect(screen.queryByRole('option', { name: /^close/ })).toBeNull();
  expect(screen.queryByRole('option', { name: /^mem/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Close conversation' }));
  await userEvent.click(screen.getByRole('button', { name: /^New conversation$/ }));
  input = await screen.findByRole('combobox', { name: 'Message' }); await type(input, '/');
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
  expect(screen.queryByRole('option', { name: /^close/ })).toBeNull();
  expect(screen.queryByRole('option', { name: /^mem/ })).toBeNull();
});


it('retains a typed terminal command on narrow surfaces without a terminal callback', async () => {
  const send = vi.fn();
  render(<ChatComposer onSend={send} commands={conversationCommands({ compactViewport: true })} />);
  const input = screen.getByRole('textbox', { name: 'Message' });
  await submit(input, '/terminal');
  await waitFor(() => expect(input.textContent).toBe('/terminal'));
  expect(screen.getByRole('alert').textContent).toBe('Terminal workbench is available on desktop.');
  expect(send).not.toHaveBeenCalled();
});

it('retains a side question when its registered execution refuses it', async () => {
  const send = vi.fn(); const side = vi.fn(() => false);
  render(<ChatComposer onSend={send} commands={conversationCommands({ side })} />);
  const input = screen.getByRole('combobox', { name: 'Message' });
  await submit(input, '/side Keep my question');
  await waitFor(() => expect(input.textContent).toBe('/side Keep my question'));
  expect(side).toHaveBeenCalledWith('Keep my question');
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('not accepted');
});


it.each(['Explain /close', 'Please do not use /close'])('completes a slash word in prose %s without executing it', async text => {
  const fixture = renderCommandFixture(); const input = await open();
  await type(input, text);
  await screen.findByRole('option', { name: /^close/ });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(input.textContent).toBe(text);
  expect(fixture.requests.filter(request => ['PATCH', 'PUT', 'POST'].includes(request.method))).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(1));
  expect(fixture.requests.filter(request => request.method === 'PATCH' || request.method === 'PUT')).toHaveLength(0);
  expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull();
});

it('discards a late command failure after switching conversations and restores only its own draft', async () => {
  let fail!: () => void;
  renderCommandFixture({ patch: () => new Promise(resolve => { fail = () => resolve({ status: 500, statusText: 'Internal Server Error', body: {} }); }) });
  let input = await open(); await submit(input, '/close');
  await waitFor(() => expect(fail).toBeTypeOf('function'));
  await userEvent.click(screen.getByRole('button', { name: 'Close conversation' }));
  await userEvent.click(await screen.findByRole('button', { name: /Conversation Other conversation/ }));
  input = await screen.findByRole('combobox', { name: 'Message' }); await type(input, 'Other draft');
  await act(async () => { fail(); await Promise.resolve(); });
  await waitFor(() => expect(input.textContent).toBe('Other draft'));
  expect(input.closest('[data-nc-composer]')?.querySelector('[role="alert"]')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Close conversation' }));
  input = await open(); await waitFor(() => expect(input.textContent).toBe('/close'));
  expect(input.closest('[data-nc-composer]')?.querySelector('[role="alert"]')).toBeNull();
});

const gestures = ['Enter', 'Tab', 'Shift+Enter', 'Shift+Tab', 'IME Enter', 'click'] as const;
it.each(['close'].flatMap(command => gestures.map(gesture => [command, gesture] as const)))(
  'menu /%s with %s waits for completion before submit executes once', async (command, gesture) => {
    const fixture = renderCommandFixture(); const input = await open();
    await type(input, `/${command}`);
    const option = await screen.findByRole('option', { name: new RegExp(`^${command}`) });
    if (gesture === 'click') await userEvent.click(option);
    else fireEvent.keyDown(input, { key: gesture.includes('Tab') ? 'Tab' : 'Enter',
      shiftKey: gesture.startsWith('Shift'), keyCode: gesture === 'IME Enter' ? 229 : undefined });
    if (gesture === 'IME Enter') {
      expect(screen.getByRole('option', { name: new RegExp(`^${command}`) })).toBe(option);
      expect(input.textContent).toBe(`/${command}`);
      expect(fixture.requests.filter(request => ['PATCH', 'PUT', 'POST'].includes(request.method))).toHaveLength(0);
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Commands' })).toBeNull());
    expect(input.textContent).toBe(`/${command}`);
    expect(fixture.requests.filter(request => ['PATCH', 'PUT', 'POST'].includes(request.method))).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(fixture.requests.filter(request => command === 'close' ? request.method === 'PATCH' : request.path.endsWith('/control'))).toHaveLength(1));
    expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(0);
  });

it('middle-of-word menu completion has no writes', async () => {
  const fixture = renderCommandFixture(); const input = await open();
  await type(input, '/close'); await screen.findByRole('option', { name: /^close/ });
  const range = document.createRange(); range.setStart(input.firstChild!, 3); range.collapse(true);
  const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
  fireEvent.keyDown(input, { key: 'Tab' });
  expect(fixture.requests.filter(request => ['PATCH', 'PUT', 'POST'].includes(request.method))).toHaveLength(0);
});

it.each(['Explain /close', 'First line\n/close'])(
  'whole draft %s never executes a command', async text => {
    const fixture = renderCommandFixture(); const input = await open();
    await submit(input, text);
    await waitFor(() => expect(fixture.requests.filter(request => request.path.endsWith('/messages'))).toHaveLength(1));
    expect(fixture.requests.filter(request => request.method === 'PATCH' || request.method === 'PUT')).toHaveLength(0);
  });


it.each(['/rename New title', '/pin', '/unpin', '/askme', '/sandbox', '/fullaccess'])('sends removed command %s as ordinary text', async text => {
  const fixture = renderCommandFixture(); const input = await open();
  await submit(input, text);
  await waitFor(() => expect(fixture.requests.filter(request => request.path.endsWith('/messages')).map(request => request.body))
    .toEqual([expect.objectContaining({ content: text })]));
  expect(fixture.requests.filter(request => request.method === 'PATCH' || request.method === 'PUT')).toHaveLength(0);
});
