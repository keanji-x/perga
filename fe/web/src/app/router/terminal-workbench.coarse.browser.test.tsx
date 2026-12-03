import '../../styles/entry.css';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { setupWorkbench, terminal as terminalFixture } from './terminal-workbench-fixture.tsx';
import { workbenchSockets } from '../../features/track/workbench/socket-fixture.ts';

beforeAll(async () => { await import('../../systems/terminal/xterm-view.tsx'); });
afterEach(() => { cleanup(); document.getElementById('root')?.remove(); vi.unstubAllGlobals(); });

it('hides phone entries and rejects manual commands locally while keeping the draft', async () => {
  await page.viewport(414, 896);
  const fixture = setupWorkbench();
  await page.getByRole('textbox', { name: 'Chat message' }).click();
  const composer = page.getByRole('combobox', { name: 'Message' });
  expect(screen.queryByRole('button', { name: 'Terminal workbench' })).toBeNull();
  await composer.fill('/');
  expect(screen.queryByRole('option', { name: /terminal/u })).toBeNull();
  for (const text of ['/terminal', '/terminal echo unsafe']) {
    await composer.fill(text); await composer.click(); await userEvent.keyboard('{Enter}');
    await expect.element(page.getByText('Terminal workbench is available on desktop.')).toBeVisible();
    await expect.element(composer).toHaveTextContent(text);
  }
  expect(document.querySelector('[data-nc-terminal-pane]')).toBeNull();
  // The stationary dock's native form boundary must refuse the same command too.
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  const dock = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Chat message' });
  fireEvent.change(dock, { target: { value: '/terminal' } });
  fireEvent.submit(dock.closest('form')!);
  expect(dock.value).toBe('/terminal');
  // Opening history still acknowledges reading; neither command creates or sends anything.
  expect(fixture.requests.filter(request => request.method === 'POST' && !request.path.startsWith('/api/v1/read-receipts/'))).toEqual([]);
});

it('returns a mobile terminal bookmark to the report without attaching a PTY', async () => {
  await page.viewport(414, 896);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const fixture = setupWorkbench({ terminals: [terminalFixture('phone')], initialCard: 'phone' });
  await screen.findByRole('textbox', { name: 'Chat message' });
  await waitFor(() => expect(fixture.router.state.location.search).not.toHaveProperty('card'));
  expect(screen.queryByRole('button', { name: 'New terminal' })).toBeNull();
  expect(document.querySelector('[data-nc-terminal-pane]')).toBeNull();
  expect(sockets).toHaveLength(0);
  expect(fixture.posts()).toHaveLength(0);
});

it('uses viewport width on a coarse desktop and hides the retained host without focus on compact transition', async () => {
  await page.viewport(1280, 900);
  const { sockets, Socket } = workbenchSockets(); vi.stubGlobal('WebSocket', Socket);
  const fixture = setupWorkbench({ terminals: [terminalFixture('shell')] });
  await page.getByRole('button', { name: /^shell/ }).click();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].open());
  const input = document.querySelector('[data-nc-terminal-input]');
  await page.viewport(414, 896);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Terminal workbench' })).toBeNull());
  expect(screen.queryByRole('textbox', { name: 'Terminal input' })).toBeNull();
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(input);
  expect(document.querySelectorAll('[data-nc-terminal-pane]')).toHaveLength(1);
  expect(sockets[0].readyState).toBe(1);
  await page.getByRole('textbox', { name: 'Chat message' }).click();
  const composer = page.getByRole('combobox', { name: 'Message' });
  await composer.fill('keep phone draft');
  const editor = composer.element();
  document.getSelection()!.collapse(editor.firstChild, 5);
  await page.viewport(1280, 900);
  await expect.element(page.getByRole('button', { name: 'Hide terminal' })).toBeVisible();
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('shell');
  expect(document.activeElement).not.toBe(input);
  await expect.element(composer).toHaveFocus();
  expect(composer.element()).toBe(editor);
  expect(editor.textContent).toBe('keep phone draft');
  expect(document.getSelection()?.focusOffset).toBe(5);
  expect(document.querySelector('[data-nc-terminal-input]')).toBe(input);
  expect(fixture.requests.some(request => request.method === 'DELETE')).toBe(false);
  expect(fixture.posts()).toHaveLength(0);
});
