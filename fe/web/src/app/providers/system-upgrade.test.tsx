import { focusManager,QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { act,cleanup,render,screen,waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach,expect,it,vi } from 'vitest';
import type { SystemUpgradeProgress } from '../../../../core/api/perga-v1.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { DATABASE_ID_KEY,DB_INSTANCE_ID_KEY } from '../../../../core/keys/storage.ts';
import { ConnectionStatusScope,SystemUpgradeProvider } from './connection-status.tsx';
import { ServerCompatGate,WEB_COMPAT_VERSION } from './public.tsx';
import { SystemUpgradeMonitor,useSystemUpgrade } from './system-upgrade.tsx';

afterEach(() => { cleanup(); focusManager.setFocused(undefined); vi.useRealTimers(); });
function Observation() {
  const state = useSystemUpgrade();
  return <output>{state?.info?.webBuildId}:{String(state?.webRefreshAvailable)}</output>;
}
it('reads on startup, polls, refreshes immediately on reconnect, and cleans up', async () => {
  vi.useFakeTimers();
  let build = 'web-1';
  const send = vi.fn(() => Promise.resolve({ status: 200, statusText: 'OK', body: { releaseId: 'r1', webBuildId: build, hostBuildId: 'h1', bridgeBuildId: 'b1', schemaVersion: 11, draining: false, activeDispatches: 0 } }));
  const transport = { send };
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() }, { report: vi.fn() });
  function Connection({ connected, children }: { connected: boolean; children: ReactNode }) {
    return <ConnectionStatusScope value={{ connected, label: '', detail: '' }}>{children}</ConnectionStatusScope>;
  }
  const client = new QueryClient();
  const content = (connected: boolean) => <QueryClientProvider client={client}><SystemUpgradeProvider><Connection connected={connected}>
    <SystemUpgradeMonitor transport={transport} unauthorized={unauthorized} /><Observation />
  </Connection></SystemUpgradeProvider></QueryClientProvider>;
  const mounted = render(content(false));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByRole('status').textContent).toBe('web-1:false');
  const startupReads = send.mock.calls.length;
  build = 'web-2';
  mounted.rerender(content(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(send.mock.calls.length).toBe(startupReads + 1);
  expect(screen.getByRole('status').textContent).toBe('web-2:true');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(send.mock.calls.length).toBe(startupReads + 2);
  focusManager.setFocused(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(send.mock.calls.length).toBe(startupReads + 2);
  mounted.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(send.mock.calls.length).toBe(startupReads + 2);
});

it('polls every 1500ms while an upgrade is active and returns to 5000ms once idle', async () => {
  vi.useFakeTimers();
  let upgradeProgress: SystemUpgradeProgress | null = {
    jobId: 'job-1', phase: 'staging', newReleaseId: 'v1.2.0', mode: 'restart',
  };
  const send = vi.fn(() => Promise.resolve({
    status: 200, statusText: 'OK',
    body: {
      releaseId: 'r1', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
      schemaVersion: 11, draining: false, activeDispatches: 0, upgradeProgress,
    },
  }));
  const transport = { send };
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() }, { report: vi.fn() });
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><SystemUpgradeProvider>
    <SystemUpgradeMonitor transport={transport} unauthorized={unauthorized} />
  </SystemUpgradeProvider></QueryClientProvider>);

  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const afterInitial = send.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(send.mock.calls.length).toBe(afterInitial + 1);

  upgradeProgress = null;
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  const afterSettled = send.mock.calls.length;
  expect(afterSettled).toBe(afterInitial + 2);

  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(send.mock.calls.length).toBe(afterSettled);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(send.mock.calls.length).toBe(afterSettled + 1);
});

it.each([['stable-db', false], ['different-db', true]] as const)('handles a Perga Host boot with database %s (reload: %s)', async (databaseId, switched) => {
  const values = new Map<string, string>([[DB_INSTANCE_ID_KEY, 'old-boot'], [DATABASE_ID_KEY, 'stable-db']]);
  const reload = vi.fn();
  const client = new QueryClient();
  const runtime = { fetchVersion: () => Promise.resolve({ pergaV1: true, webCompatVersion: WEB_COMPAT_VERSION, minWebCompatVersion: WEB_COMPAT_VERSION, syncEventVersion: 1, dbInstanceId: 'new-boot', databaseId }),
    reload, deleteDatabase: vi.fn(), idbDatabaseName: 'test-db', storage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } } };
  render(<ServerCompatGate client={client} runtime={runtime} cursorStore={{ clear: vi.fn() }} renderEventBridge={() => <span>Live bridge</span>}><textarea aria-label="Draft" defaultValue="keep me" /></ServerCompatGate>);
  if (switched) {
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.queryByRole('textbox')).toBeNull();
  } else {
    await waitFor(() => expect(screen.getByText('Live bridge')).toBeTruthy());
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('keep me');
  }
});
