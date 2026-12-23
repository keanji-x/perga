import { prepareReportDocument } from '../../features/report/document/preparation.ts';
// @vitest-environment jsdom
// The Settings panel is one element for the whole visit, not one per section; only
// the real router can produce the navigation that would destroy it.
import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider,createMemoryHistory } from '@tanstack/react-router';
import { act,cleanup,render,screen,waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, type ReactNode } from 'react';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';

import type { SystemReleaseCheckResponse,SystemUpgradeProgress,SystemUpgradeReceipt } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportPort,ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import type { SystemUpgradeStore } from '../../../../core/domain/system-upgrade.ts';
import { SystemUpgradeProvider,useSystemUpgradeStore } from '../providers/connection-status.tsx';
import { SystemUpgradeMonitor } from '../providers/system-upgrade.tsx';
import { createAppRouter } from '../router/public.tsx';
import { ThemeProvider } from '../theme/public.tsx';
import { settingsSectionForPath } from './settings-overlay.tsx';

const unauthorized = createUnauthorizedChannel({ enqueue: (task) => task() });

beforeEach(() => {
  // Astryx's Spinner calls `matchMedia` unguarded; `app/theme` deliberately
  // branches on it being absent, so this is stubbed per file, never globally.
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function bodyFor(path: string): unknown {
  if (path === '/api/v1/areas') return [];
  if (path === '/api/v1/settings') return { rev: 1, sections: [], fields: [], values: {} };
  if (path === '/api/plugins') return [];
  if (path === '/api/v1/templates') return [];
  return [];
}

const defaultTransport: ApiTransportPort = {
  send(request) {
    return Promise.resolve({ status: 200, statusText: 'OK', body: bodyFor(request.path) });
  },
};

function ObserveUpgradeStore({ observe }: Readonly<{ observe: (store: SystemUpgradeStore) => void }>) {
  const store = useSystemUpgradeStore();
  useEffect(() => { if (store !== null) observe(store); }, [observe, store]);
  return null;
}

function renderApp(initialEntry: string, transport = defaultTransport, upgradeObserver?: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ prepareReport: prepareReportDocument,
    transport, unauthorized, client,
  });
  router.update({ history: createMemoryHistory({ initialEntries: [initialEntry] }) });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider storage={{ getItem: () => null, setItem: () => undefined }}>
        <SystemUpgradeProvider>
          {upgradeObserver}
          <RouterProvider router={router} />
        </SystemUpgradeProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return router;
}

const release: SystemReleaseCheckResponse = {
  currentReleaseId: 'v1.0.0', currentVersion: 'v1.0.0', repository: 'keanji-x/perga', latestTag: 'v1.1.0',
  releaseName: null, htmlUrl: 'https://github.com/keanji-x/perga/releases/tag/v1.1.0', publishedAt: null, body: null,
  updateAvailable: true, canApply: true, cannotApplyReason: null, changedComponents: ['web'],
  restartHost: false, restartTermBridge: false, checkedAtMs: 123,
};

function renderReleaseSettings() {
  let store!: SystemUpgradeStore;
  const check = vi.fn<() => Promise<ApiTransportResponse>>().mockResolvedValue({ status: 200, statusText: 'OK', body: release });
  renderApp('/settings/about', {
    send(request) {
      if (request.path === '/api/v1/system/updates/check') return check();
      if (request.path === '/api/v1/system/updates/apply') {
        return Promise.resolve({ status: 202, statusText: 'Accepted', body: { jobId: 'job-1', status: 'queued' } });
      }
      return defaultTransport.send(request);
    },
  }, <ObserveUpgradeStore observe={value => { store = value; }} />);
  const receiveReceipt = (jobId: string, status: SystemUpgradeReceipt['status'], finishedAt: number) => {
    act(() => store.acceptStatus({
      draining: false, activeDispatches: 0,
      receipt: { jobId, oldReleaseId: 'v1.0.0', newReleaseId: 'v1.1.0', status,
        error: null, rollbackError: null, notifyTrackId: null, finishedAt, changed: ['web'] },
    }));
  };
  return { check, receiveReceipt, getStore: () => store };
}

describe('settingsSectionForPath', () => {
  it('maps every settings path to a pane and nothing else to one', () => {
    expect(settingsSectionForPath('/settings')).toBe('appearance');
    // General left with the task-concurrency control (#1830 S2b).
    expect(settingsSectionForPath('/settings/general')).toBeNull();
    expect(settingsSectionForPath('/settings/network')).toBeNull();
    expect(settingsSectionForPath('/settings/appearance')).toBe('appearance');
    expect(settingsSectionForPath('/settings/shortcuts')).toBe('shortcuts');
    expect(settingsSectionForPath('/settings/plugins')).toBeNull();
    expect(settingsSectionForPath('/settings/about')).toBe('about');
    // A stale bookmark to a removed route must leave the dialog shut, not open it on a fallback pane.
    expect(settingsSectionForPath('/settings/templates')).toBeNull();
    expect(settingsSectionForPath('/settings/templates/dev')).toBeNull();
    // Shut everywhere else, including a path that merely starts with the same letters.
    expect(settingsSectionForPath('/')).toBeNull();
    expect(settingsSectionForPath('/track/w1')).toBeNull();
    expect(settingsSectionForPath('/settingsish')).toBeNull();
  });
});

describe('Settings overlay', () => {
  it('keeps one panel element across its own section navigation', async () => {
    renderApp('/settings');
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    dialog.setAttribute('data-nc-test-marked', '');

    await userEvent.click(screen.getByRole('button', { name: 'Planners' }));
    await screen.findByRole('heading', { name: 'Planners' });
    // Same node, not merely a node: a remounted panel replays the entrance animation.
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBe(dialog);

    await userEvent.click(screen.getByRole('button', { name: 'Appearance' }));
    await screen.findByRole('heading', { name: 'Appearance' });
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBe(dialog);
    expect(document.querySelectorAll('[role="dialog"][data-nc-test-marked]')).toHaveLength(1);
  });

  it('opens on a deep link and closes to Today', async () => {
    const router = renderApp('/settings/planners');
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(screen.getByRole('button', { name: 'Planners' }).getAttribute('aria-current')).toBe('page');

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull());
    expect(router.state.location.pathname).toBe('/');
  });

  it('is shut on a route that is not Settings', async () => {
    renderApp('/');
    await screen.findByRole('navigation', { name: 'Workspace' });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });
});

describe('Settings About release updates', () => {
  const info = {
    releaseId: 'v1.0.0', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
    schemaVersion: 11, draining: false, activeDispatches: 0,
  };
  it('does not revert to queued when progress ends before the receipt arrives', async () => {
    const { getStore, receiveReceipt } = renderReleaseSettings();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
    await screen.findByText(/Update to v1.1.0 queued/);
    act(() => getStore().acceptInfo({ ...info, upgradeProgress: {
      jobId: 'job-1', phase: 'staging', newReleaseId: null, mode: null,
    } }));
    expect(screen.getByText('Downloading and verifying v1.1.0…')).toBeTruthy();
    act(() => getStore().acceptInfo({ ...info, upgradeProgress: null }));
    expect(screen.getByText('Finalizing update to v1.1.0…')).toBeTruthy();
    receiveReceipt('job-1', 'failed', 201);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
  });

  it('clears an obsolete update offer when another client installs the checked release', async () => {
    const { getStore } = renderReleaseSettings();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await screen.findByRole('button', { name: 'Pull & update' });
    act(() => getStore().acceptInfo(info));
    act(() => getStore().acceptInfo({ ...info, releaseId: release.latestTag, webBuildId: 'w2' }));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
  });

  it.each(['failed', 'succeeded'])('reconciles a matching %s receipt after an unrelated receipt', async (status) => {
    const { receiveReceipt } = renderReleaseSettings();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
    const queuedMessage = 'Update to v1.1.0 queued. Follow progress in the upgrade banner.';
    await screen.findByText(queuedMessage);

    receiveReceipt('other-job', 'succeeded', 200);
    expect(screen.getByText(queuedMessage)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Check/ })).toBeNull();

    receiveReceipt('job-1', status, 201);
    expect(screen.queryByText(queuedMessage)).toBeNull();
    if (status === 'failed') {
      expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Pull & update' })).toBeTruthy();
    } else {
      expect(screen.getByRole('button', { name: 'Check for updates' })).toBeTruthy();
      expect(screen.queryByText(/v1\.1\.0 is available/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
    }
  });

  it('retains the previous release when rechecking rejects at the transport', async () => {
    const { check } = renderReleaseSettings();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    const recheck = await screen.findByRole('button', { name: 'Check again' });
    check.mockRejectedValueOnce(new Error('network unavailable'));
    await userEvent.click(recheck);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not complete the release check.');
    expect(screen.getByText(/v1\.1\.0 is available/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pull & update' })).toBeTruthy();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('retains expanded Markdown release notes when the upgrade request times out', async () => {
    renderApp('/settings/about', {
      async send(request) {
        if (request.path === '/api/v1/system/updates/check') {
          return { status: 200, statusText: 'OK', body: { ...release, body: '## Install\n\n[Changelog](https://github.com/keanji-x/perga)' } };
        }
        if (request.path === '/api/v1/system/updates/apply') {
          return { status: 409, statusText: 'Conflict', body: { code: 'conflict', error: 'GitHub release request timed out.' } };
        }
        return defaultTransport.send(request);
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    const summary = await screen.findByText('Release notes', { selector: 'summary' });
    await userEvent.click(summary);
    await userEvent.click(screen.getByRole('button', { name: 'Pull & update' }));
    expect((await screen.findByRole('alert')).textContent).toContain('GitHub release request timed out.');
    expect(summary.closest('details')?.open).toBe(true);
    expect(screen.getByRole('heading', { name: 'Install' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Changelog' })).toBeTruthy();
  });

  it('checks status instead of offering a second update after a lost response', async () => {
    const apply = vi.fn();
    const status = vi.fn();
    renderApp('/settings/about', {
      async send(request) {
        if (request.path === '/api/v1/system/info') {
          status(request.method);
          return { status: 200, statusText: 'OK', body: {
            releaseId: 'v1.0.0', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
            schemaVersion: 11, draining: false, activeDispatches: 0, upgradeProgress: null,
          } };
        }
        if (request.path === '/api/v1/system/updates/check') return { status: 200, statusText: 'OK', body: release };
        if (request.path === '/api/v1/system/updates/apply') {
          apply();
          throw new Error('lost response');
        }
        return defaultTransport.send(request);
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
    const check = await screen.findByRole('button', { name: 'Check status' });
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
    await userEvent.click(check);
    expect((await screen.findByRole('alert')).textContent).toContain('No active update');
    expect(screen.getByRole('button', { name: 'Check status' })).toBeTruthy();
    expect(status.mock.calls).toEqual([['GET']]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
  });

  it('requires a fresh check when the release now needs restart consent', async () => {
    let checks = 0;
    const apply = vi.fn();
    renderApp('/settings/about', {
      async send(request) {
        if (request.path === '/api/v1/system/updates/check') {
          checks++;
          return { status: 200, statusText: 'OK', body: { ...release, restartTermBridge: checks > 1 } };
        }
        if (request.path === '/api/v1/system/updates/apply') {
          apply();
          return { status: 409, statusText: 'Conflict', body: { code: 'precondition_failed', error: 'Confirm restart.' } };
        }
        return defaultTransport.send(request);
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
    expect(await screen.findByText(/restart impact changed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));
    expect(await screen.findByRole('button', { name: 'Confirm update' })).toBeTruthy();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('invalidates system info on apply so About immediately displays live upgrade progress', async () => {
    let infoCalls = 0;
    let progress: SystemUpgradeProgress | null = null;
    const transport: ApiTransportPort = {
      send(request) {
        if (request.path === '/api/v1/system/info') {
          infoCalls++;
          return Promise.resolve({
            status: 200, statusText: 'OK',
            body: {
              releaseId: 'v1.0.0', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
              schemaVersion: 11, draining: false, activeDispatches: 0, upgradeProgress: progress,
            },
          });
        }
        if (request.path === '/api/v1/system/updates/check') {
          return Promise.resolve({ status: 200, statusText: 'OK', body: release });
        }
        if (request.path === '/api/v1/system/updates/apply') {
          progress = { jobId: 'job-1', phase: 'staging', newReleaseId: null, mode: 'restart' };
          return Promise.resolve({ status: 202, statusText: 'Accepted', body: { jobId: 'job-1', status: 'queued' } });
        }
        return defaultTransport.send(request);
      },
    };
    renderApp('/settings/about', transport, <SystemUpgradeMonitor transport={transport} unauthorized={unauthorized} />);

    await waitFor(() => expect(infoCalls).toBeGreaterThanOrEqual(1));
    const readsBeforeApply = infoCalls;
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pull & update' }));

    await waitFor(() => expect(infoCalls).toBeGreaterThan(readsBeforeApply));
    expect(await screen.findByText('Downloading and verifying v1.1.0…')).toBeTruthy();
  });
});
