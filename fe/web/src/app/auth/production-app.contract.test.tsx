// @vitest-environment jsdom
import { Button } from '../../ui/button/public.tsx';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryHistory,createRootRoute,createRouter } from '@tanstack/react-router';
import { cleanup,fireEvent,render,screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach,expect,it,vi } from 'vitest';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { useSignOut } from './current-user.tsx';
import { LogoutGate } from './logout-gate.tsx';
import { ProductionApp } from './production-app.tsx';

afterEach(cleanup);

function PrivateWorkspace() {
  const signOut = useSignOut();
  return <><p>Private workspace</p><button type="button" onClick={() => signOut?.('original')}>Sign out</button></>;
}

it('locks the workspace and retries logout with the original session ID', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce({ status: 204, statusText: 'No Content', body: undefined });
  const complete = vi.fn();
  render(<LogoutGate transport={{ send }} onComplete={complete}><PrivateWorkspace /></LogoutGate>);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(screen.queryByText('Private workspace')).toBeNull();
  const retry = await screen.findByRole('button', { name: 'Retry sign out' });
  expect(complete).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
  expect(send).toHaveBeenCalledTimes(2);
  for (const request of send.mock.calls.map(([request]) => request as unknown)) {
    expect(request).toMatchObject({
      method: 'POST', path: '/api/v1/auth/logout', headers: { 'X-Perga-Session-Id': 'original' },
    });
  }
});

it('installs one depth adapter through ProductionApp for native, Perga and portal login actions', async () => {
  const client = new QueryClient();
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
  const transport = { send: () => Promise.resolve({ status: 401, statusText: 'Unauthorized', body: {} }) };
  const view = render(<ProductionApp transport={transport} unauthorized={unauthorized} client={client}
    runtime={{ fetchVersion: vi.fn(), reload: vi.fn(), deleteDatabase: vi.fn(), idbDatabaseName: 'test', storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() } }}
    cursorStore={{ clear: vi.fn() }} router={createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() })}
    renderLogin={() => <><button>Native login</button><Button label="Perga login" />{createPortal(<button>Portal login</button>, document.body)}</>}
    renderError={() => <p>Error</p>} />);
  await screen.findByRole('button', { name: 'Native login' });
  for (const name of ['Native login', 'Perga login', 'Portal login']) {
    const button = screen.getByRole('button', { name });
    const animate = vi.spyOn(button, 'animate');
    fireEvent.keyDown(button, { key: ' ' });
    expect(animate).toHaveBeenCalledOnce();
    fireEvent.keyUp(button, { key: ' ' });
    expect(animate).toHaveBeenCalledTimes(2);
    animate.mockRestore();
  }
  const button = screen.getByRole('button', { name: 'Native login' });
  const animate = vi.spyOn(button, 'animate');
  fireEvent.keyDown(button, { key: 'Enter' });
  const owned = animate.mock.results[0].value as Animation; view.unmount();
  expect(owned.playState).toBe('idle');
  animate.mockRestore();
});
