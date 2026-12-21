import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SystemUpgradeStore } from '../../../../core/domain/system-upgrade.ts';
import { SystemUpgradeBanner } from './system-upgrade-banner.tsx';
import { AboutPane } from '../../features/settings/public.tsx';

afterEach(cleanup);
it('shows draining and upgrade reconnect status without a refresh for a release-only change', () => {
  const store = new SystemUpgradeStore();
  store.acceptInfo({ releaseId: 'r1', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1', schemaVersion: 11, draining: true, activeDispatches: 3 });
  const refresh = vi.fn();
  const mounted = render(<SystemUpgradeBanner state={store.read()} connected onRefresh={refresh} onDismiss={vi.fn()} />);
  expect(screen.getByRole('status').textContent).toContain('3 active dispatches');
  mounted.rerender(<SystemUpgradeBanner state={store.read()} connected={false} onRefresh={refresh} onDismiss={vi.fn()} />);
  expect(screen.getByRole('status').textContent).toContain('Reconnecting during upgrade');
  store.acceptInfo({ ...store.read().info!, releaseId: 'r2' });
  mounted.rerender(<SystemUpgradeBanner state={store.read()} connected onRefresh={refresh} onDismiss={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
});
it('offers one explicit refresh, preserves a mounted draft, and dismisses only the receipt', () => {
  const store = new SystemUpgradeStore();
  store.acceptInfo({ releaseId: 'r1', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1', schemaVersion: 11, draining: false, activeDispatches: 0 });
  const refresh = vi.fn();
  function content() { return <><SystemUpgradeBanner state={store.read()} connected onRefresh={refresh} onDismiss={() => store.dismissReceipt()} /><textarea aria-label="Draft" defaultValue="unsent words" /></>; }
  const mounted = render(content());
  store.acceptInfo({ ...store.read().info!, webBuildId: 'w2' });
  store.acceptStatus({ draining: false, activeDispatches: 0, receipt: { jobId: 'j1', oldReleaseId: 'r1', newReleaseId: 'r2', status: 'rolled-back', error: 'Failed health check', rollbackError: null, notifyTrackId: null, finishedAt: 100, changed: ['host'] } });
  mounted.rerender(content());
  expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('unsent words');
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss upgrade receipt' }));
  mounted.rerender(content());
  expect(screen.queryByText(/rolled-back/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(refresh).toHaveBeenCalledTimes(1);
});
it('shows current system identity, drain counts, and latest receipt in About', () => {
  const store = new SystemUpgradeStore();
  act(() => store.acceptInfo({ releaseId: 'release-current', webBuildId: 'web-current', hostBuildId: 'host-resident', bridgeBuildId: 'bridge', schemaVersion: 11, draining: true, activeDispatches: 4 }));
  store.acceptStatus({ draining: true, activeDispatches: 4, receipt: { jobId: 'latest-job', oldReleaseId: 'old-release', newReleaseId: 'release-current', status: 'succeeded', error: null, rollbackError: null, notifyTrackId: null, finishedAt: 100, changed: ['web'] } });
  render(<AboutPane system={store.read()} />);
  expect(screen.getByText('Latest upgrade receipt')).toBeTruthy();
  expect(screen.getByText(/Upgrade succeeded: old-release/)).toBeTruthy();
  for (const value of ['Release', 'release-current', 'Web build', 'web-current', 'Host build', 'host-resident', 'Schema version', '11', 'Status', 'Draining', 'Active dispatches', '4']) expect(screen.getByText(value)).toBeTruthy();
});
it('shows active staging upgrade progress in the banner before draining begins', () => {
  const store = new SystemUpgradeStore();
  store.acceptReceipt({ jobId: 'previous', oldReleaseId: 'v0.9.0', newReleaseId: 'v1.0.0', status: 'failed',
    error: 'Previous failure', rollbackError: null, notifyTrackId: null, finishedAt: 100, changed: [] });
  store.acceptInfo({
    releaseId: 'v1.0.0', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
    schemaVersion: 11, draining: false, activeDispatches: 0,
    upgradeProgress: { jobId: 'job-stage', phase: 'staging', newReleaseId: 'v1.2.0', mode: 'restart' },
  });
  render(<SystemUpgradeBanner state={store.read()} connected onRefresh={vi.fn()} onDismiss={vi.fn()} />);
  expect(screen.getByText('Upgrading')).toBeTruthy();
  expect(screen.queryByText(/Previous failure/)).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Downloading and verifying v1.2.0…');
});
it('shows the recovery receipt even if the Host is still draining after a failed rollback', () => {
  const store = new SystemUpgradeStore();
  store.acceptInfo({ releaseId: 'r1', webBuildId: 'w1', hostBuildId: 'h1', bridgeBuildId: 'b1',
    schemaVersion: 11, draining: true, activeDispatches: 0,
    upgradeProgress: { jobId: 'rollback', phase: 'rolling-back', newReleaseId: 'r2', mode: 'restart' } });
  const banner = () => <SystemUpgradeBanner state={store.read()} connected onRefresh={vi.fn()} onDismiss={vi.fn()} />;
  const view = render(banner());
  expect(screen.getByRole('status').textContent).toContain('Rolling back upgrade…');
  store.acceptStatus({ draining: true, activeDispatches: 0, receipt: {
    jobId: 'rollback', oldReleaseId: 'r1', newReleaseId: 'r2', status: 'recovery-required',
    error: 'Update failed', rollbackError: 'Cannot restart Host', notifyTrackId: null, finishedAt: 10, changed: ['host'],
  } });
  view.rerender(banner());
  expect(screen.getByText('Upgrade recovery required')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Cannot restart Host');
  expect(screen.getByRole('button', { name: 'Dismiss upgrade receipt' })).toBeTruthy();
});
