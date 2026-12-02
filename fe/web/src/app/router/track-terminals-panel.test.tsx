import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { setupWorkbench, terminal } from './terminal-workbench-fixture.tsx';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); vi.restoreAllMocks(); });

it('keeps aggregate sessions out of the tools inventory', async () => {
  setupWorkbench({ terminals: [terminal('shell')] });
  const workbench = await screen.findByRole('region', { name: 'Terminals' });
  expect(await within(workbench).findByRole('button', { name: /^shell/ })).toBeTruthy();
  expect(within(workbench).queryByRole('button', { name: /Main discussion/ })).toBeNull();
  expect(await screen.findByRole('button', { name: 'Conversation Main discussion' })).toBeTruthy();
});

it('opens an inventory terminal in the workbench and hides it without removing it', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('shell')] });
  await userEvent.click(await screen.findByRole('button', { name: /^shell/ }));
  await screen.findByText('Connecting…');
  expect(document.querySelector('[data-nc-terminal-pane]:not([hidden])')?.getAttribute('data-nc-terminal-pane')).toBe('shell');
  await userEvent.click(screen.getByRole('button', { name: 'Hide terminal' }));
  expect(screen.getByRole('button', { name: /^shell/ })).toBeTruthy();
  expect(fixture.requests.filter(request => request.method === 'DELETE')).toEqual([]);
});

it.each(['shell', 'missing'])('retains ?card=%s until the tools read succeeds', async card => {
  let release!: () => void;
  const toolsRead = new Promise<void>(resolve => { release = resolve; });
  const fixture = setupWorkbench({ initialCard: card, toolsRead,
    terminals: [terminal('shell')] });
  await screen.findByRole('region', { name: 'Terminals' });
  await waitFor(() => expect(fixture.requests.some(request => request.path === '/api/v1/tracks/workbench/terminals' && request.method === 'GET')).toBe(true));
  expect(fixture.router.state.location.search).toHaveProperty('card', card);
  await act(async () => { release(); await toolsRead; });
  if (card === 'shell') {
    await screen.findByRole('button', { name: 'Hide terminal' });
    expect(fixture.router.state.location.search).toHaveProperty('card', card);
  } else await waitFor(() => expect(fixture.router.state.location.search).not.toHaveProperty('card'));
});

it('retains the requested card when the tools read fails', async () => {
  let refuse!: (error: Error) => void;
  const toolsRead = new Promise<void>((_resolve, reject) => { refuse = reject; });
  const fixture = setupWorkbench({ initialCard: 'shell', toolsRead });
  await screen.findByRole('region', { name: 'Terminals' });
  await act(async () => { refuse(new Error('Tools unavailable')); await toolsRead.catch(() => undefined); });
  await waitFor(() => expect(fixture.client.getQueryState(['track', 'workbench', 'tools'])?.status).toBe('error'));
  expect(fixture.router.state.location.search).toHaveProperty('card', 'shell');
});

it('shows the tools empty state when the Workbench is expanded beside a conversation', async () => {
  setupWorkbench();
  const workbench = await screen.findByRole('region', { name: 'Terminals' });
  await userEvent.click(within(workbench).getByRole('button', { name: 'Terminals' }));
  expect(workbench.textContent).toContain('No terminals yet');
  expect(await screen.findByRole('button', { name: 'Conversation Main discussion' })).toBeTruthy();
});

it('preserves the tools order and selects an existing terminal without creating one', async () => {
  const fixture = setupWorkbench({ terminals: [terminal('first'), terminal('second')] });
  const workbench = await screen.findByRole('region', { name: 'Terminals' });
  await within(workbench).findByRole('button', { name: /^second/ });
  const rows = [...workbench.querySelectorAll('[data-nc-row]')];
  expect(rows.map(row => row.getAttribute('data-nc-row'))).toEqual(['tool:first', 'tool:second']);
  for (const row of rows) {
    expect(row.querySelector('[data-nc-status]')?.getAttribute('data-nc-status')).toBe('running');
    expect(row.querySelector('button')?.getAttribute('aria-description')).toBe('session running');
  }
  await act(async () => { await fixture.router.navigate({ to: '/track/$trackId', params: { trackId: 'workbench' }, search: { card: 'second' } }); });
  await screen.findByRole('button', { name: 'Hide terminal' });
  expect(fixture.posts()).toEqual([]);
});
