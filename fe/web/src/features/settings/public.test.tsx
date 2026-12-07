// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import { SystemUpgradeStore } from '../../../../core/domain/system-upgrade.ts';
import { AccountPane } from './account.tsx';
import { bindSettingField, SettingFieldsList } from './fields.tsx';
import { SETTINGS_SECTIONS, settingsSection } from './navigation.tsx';
import { SettingsPane } from './pane.tsx';
import { AboutPane, AppearancePane } from './public.tsx';

beforeEach(() => {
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

describe('Settings pane metadata', () => {
  it.each(SETTINGS_SECTIONS)('uses the declared heading and optional lede for $id', ({ id, label }) => {
    const { lede } = settingsSection(id);
    render(<SettingsPane category={id}>Content</SettingsPane>);
    const pane = within(screen.getByRole('region', { name: label }));
    expect(pane.getByRole('heading', { name: label, level: 3 })).toBeTruthy();
    expect(pane.queryAllByRole('paragraph').map((node) => node.textContent)).toEqual(
      lede === undefined ? [] : [lede],
    );
  });
});

it('renders declared fields in order and sends each selection to its own binding', async () => {
  const onDensityChange = vi.fn<(value: 'compact' | 'cozy') => void>();
  const onSortChange = vi.fn<(value: 'recent' | 'title') => void>();
  render(<SettingFieldsList fields={[
    bindSettingField({
      id: 'density', label: 'Density', description: 'Controls row spacing.', control: 'segmented',
      options: [{ value: 'compact', label: 'Compact' }, { value: 'cozy', label: 'Cozy' }],
    }, { value: 'compact', onChange: onDensityChange }),
    bindSettingField({
      id: 'sort', label: 'Sort order', control: 'segmented',
      options: [{ value: 'recent', label: 'Recent' }, { value: 'title', label: 'Title' }],
    }, { value: 'recent', onChange: onSortChange }),
  ]} />);

  const [densityRow, sortRow] = screen.getAllByRole('listitem').map((row) => within(row));
  expect(densityRow.getByText('Controls row spacing.')).toBeTruthy();
  const density = within(densityRow.getByRole('radiogroup', { name: 'Density' }));
  const sort = within(sortRow.getByRole('radiogroup', { name: 'Sort order' }));
  expect(density.getByRole('radio', { name: 'Compact', checked: true })).toBeTruthy();
  expect(sort.getByRole('radio', { name: 'Recent', checked: true })).toBeTruthy();

  await userEvent.click(density.getByRole('radio', { name: 'Cozy' }));
  await userEvent.click(sort.getByRole('radio', { name: 'Title' }));
  expect(onDensityChange).toHaveBeenCalledExactlyOnceWith('cozy');
  expect(onSortChange).toHaveBeenCalledExactlyOnceWith('title');
});

describe('Settings appearance', () => {
  it('states the current theme in the radio group and reports the one the reader picks', async () => {
    const onThemeModeChange = vi.fn();
    render(<AppearancePane themeMode="system" onThemeModeChange={onThemeModeChange} />);
    const display = within(screen.getByRole('region', { name: 'Display' }));
    const row = within(display.getByRole('listitem'));
    expect(row.getByText("System follows your operating system's appearance.")).toBeTruthy();
    const control = within(row.getByRole('radiogroup', { name: 'Theme' }));
    expect(control.getByRole('radio', { name: 'System', checked: true })).toBeTruthy();

    await userEvent.click(control.getByRole('radio', { name: 'Dark' }));
    expect(onThemeModeChange).toHaveBeenCalledExactlyOnceWith('dark');
  });

  it('lets the reader select a theme with the arrow keys', async () => {
    const onThemeModeChange = vi.fn();
    render(<AppearancePane themeMode="light" onThemeModeChange={onThemeModeChange} />);
    expect(screen.getByRole('radio', { name: 'Light', checked: true })).toBeTruthy();
    await userEvent.tab();
    await userEvent.keyboard('{ArrowRight}');
    expect(onThemeModeChange).toHaveBeenCalledExactlyOnceWith('dark');
  });
});

it('copies the host password reset command from the Security section', async () => {
  const user = userEvent.setup();
  render(<AccountPane user={{ mode: 'owner', userId: 'test', sessionId: 'test', username: 'mira', displayName: 'Mira',
    role: 'owner', expiresAtMs: 2_000_000_000_000 }} />);
  const security = within(screen.getByRole('region', { name: 'Security' }));
  await user.click(security.getByRole('button', { name: 'Copy password reset command' }));
  expect(security.getByRole('status').textContent).toBe('Password reset command copied.');
  expect(await navigator.clipboard.readText()).toBe('perga auth passwd');
});

it('shows an alert in Security when copying the command fails', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Clipboard blocked'));
  render(<AccountPane user={{ mode: 'owner', userId: 'test', sessionId: 'test', username: 'mira', displayName: 'Mira',
    role: 'owner', expiresAtMs: 2_000_000_000_000 }} />);
  const security = within(screen.getByRole('region', { name: 'Security' }));
  await user.click(security.getByRole('button', { name: 'Copy password reset command' }));
  write.mockRestore();
  expect(security.getByRole('alert').textContent).toBe('Could not copy command.');
});

const installedBuild = Object.freeze({
  releaseId: 'v0.1.4', webBuildId: 'web-current', hostBuildId: 'host-running',
  bridgeBuildId: 'bridge-running', schemaVersion: 34, draining: false, activeDispatches: 0,
});

it('shows the installed version once and copies the build diagnostics', async () => {
  const user = userEvent.setup();
  const store = new SystemUpgradeStore();
  store.acceptInfo(installedBuild);
  render(<AboutPane system={store.read()} />);

  const version = screen.getByText('Version', { selector: 'dt' });
  expect(version.nextElementSibling?.textContent).toBe('v0.1.4');
  expect(screen.getAllByText('v0.1.4')).toHaveLength(1);
  expect(screen.queryByText('Release', { selector: 'dt' })).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
  expect((await navigator.clipboard.readText()).split('\n')).toEqual([
    'Perga', 'Version: v0.1.4', `Web build mode: ${import.meta.env.MODE}`,
    `Loaded Web commit: ${__NC_WEB_COMMIT__}`, 'Served Web build ID: web-current',
    'Host build ID: host-running', 'Terminal bridge build ID: bridge-running',
    `Web production flag: ${import.meta.env.PROD}`, 'Schema version: 34', 'Status: Active', 'Active dispatches: 0',
  ]);
});

it('preserves a custom release ID in diagnostics and displays a tagged prerelease as a version', async () => {
  const user = userEvent.setup();
  const store = new SystemUpgradeStore();
  const { rerender } = render(<AboutPane system={store.read()} systemInfoLoading />);
  const displayedVersion = () => screen.getByText('Version', { selector: 'dt' }).nextElementSibling?.textContent;
  expect(displayedVersion()).toBe('Loading…');
  rerender(<AboutPane system={store.read()} />);
  expect(displayedVersion()).toBe('Unavailable');

  store.acceptInfo({ ...installedBuild, releaseId: 'ci-main-abcdef' });
  rerender(<AboutPane system={store.read()} />);
  expect(displayedVersion()).toBe('Unavailable');
  expect(screen.queryByText('ci-main-abcdef')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
  expect((await navigator.clipboard.readText()).split('\n')).toContain('Release ID: ci-main-abcdef');

  store.acceptInfo({ ...installedBuild, releaseId: 'v0.1.5-rc.1' });
  rerender(<AboutPane system={store.read()} />);
  expect(displayedVersion()).toBe('v0.1.5-rc.1');
});

const release: SystemReleaseCheckResponse = Object.freeze({
  currentReleaseId: 'v1.0.0', currentVersion: '1.0.0', repository: 'keanji-x/perga', latestTag: 'v1.1.0',
  releaseName: null, htmlUrl: 'https://github.com/keanji-x/perga/releases/tag/v1.1.0', publishedAt: null, body: null,
  updateAvailable: true, canApply: true, cannotApplyReason: null, changedComponents: null,
  restartHost: false, restartTermBridge: false, checkedAtMs: 123,
});

function updatesFor(result: SystemReleaseCheckResponse | null) {
  return { result, checking: false, applying: false, queued: null, error: null, onCheck: vi.fn(), onApply: vi.fn() };
}

const statuses = () => screen.getAllByRole('status').map((status) => status.textContent);

describe('Settings About updates', () => {
  it('checks only when clicked and shows the checking state', async () => {
    const updates = updatesFor(null);
    const view = render(<AboutPane updates={updates} />);
    const row = within(within(screen.getByRole('region', { name: 'Updates' })).getByRole('listitem'));
    expect(row.getByText('Release updates')).toBeTruthy();
    const check = row.getByRole('button', { name: 'Check for updates' });
    expect(statuses()).toContain('Checks GitHub Releases only when you click.');
    expect(updates.onCheck).not.toHaveBeenCalled();
    await userEvent.click(check);
    expect(updates.onCheck).toHaveBeenCalledTimes(1);
    view.rerender(<AboutPane updates={{ ...updates, checking: true }} />);
    expect(check.getAttribute('aria-busy')).toBe('true');
    expect(check.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('region', { name: 'Updates' }).getAttribute('aria-busy')).toBeNull();
    expect(statuses()).toContain('Checking for updates…');
    expect(row.getByRole('status').querySelector('[data-nc-activity="working"]')).toBeTruthy();
    await userEvent.click(check);
    expect(updates.onCheck).toHaveBeenCalledTimes(1);

    view.rerender(<AboutPane updates={{ ...updatesFor(release), applying: true }} />);
    expect(statuses()).toContain('Starting update to v1.1.0…');
    expect(row.getByRole('status').querySelector('[data-nc-activity="working"]')).toBeTruthy();
  });

  it('shows the latest tag and GitHub link for an up-to-date unmanaged installation', () => {
    render(<AboutPane updates={updatesFor({ ...release, updateAvailable: false, canApply: false })} />);
    expect(statuses()).toContain('Up to date (v1.1.0).');
    expect(screen.getByRole('link', { name: 'View on GitHub' }).getAttribute('href')).toBe(release.htmlUrl);
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
  });

  it('starts a hot reload directly and shows the queued handoff', async () => {
    const updates = updatesFor(release);
    const view = render(<AboutPane updates={updates} />);
    expect(statuses()).toContain('v1.1.0 is available. Hot reload without restarting the Host.');
    await userEvent.click(screen.getByRole('button', { name: 'Pull & update' }));
    expect(updates.onApply.mock.calls).toEqual([['v1.1.0', false]]);
    expect(screen.queryByRole('button', { name: 'Confirm update' })).toBeNull();
    view.rerender(<AboutPane updates={{ ...updates, queued: { jobId: 'job-1', tag: 'v1.1.0' } }} />);
    expect(statuses()).toContain('Update to v1.1.0 queued. Follow progress in the upgrade banner.');
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
  });

  it.each([true, null])('requires inline confirmation when the terminal bridge restart is %s', async restartTermBridge => {
    const updates = updatesFor({ ...release, restartHost: restartTermBridge, restartTermBridge });
    render(<AboutPane updates={updates} />);
    const pull = () => userEvent.click(screen.getByRole('button', { name: 'Pull & update' }));
    await pull();
    expect(statuses()).toEqual(expect.arrayContaining([expect.stringContaining('Open terminal sessions will disconnect')]));
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
    expect(updates.onApply).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Confirm update' })).toBeNull();
    expect(updates.onApply).not.toHaveBeenCalled();
    await pull();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm update' }));
    expect(updates.onApply.mock.calls).toEqual([['v1.1.0', true]]);
  });

  it('shows the manual update reason and links only to HTTPS', () => {
    const manual = { ...release, canApply: false, cannotApplyReason: 'This instance is not managed by perga-ctl.' };
    const view = render(<AboutPane updates={updatesFor(manual)} />);
    expect(statuses()).toContain('v1.1.0 is available. This instance is not managed by perga-ctl.');
    const link = screen.getByRole('link', { name: 'View on GitHub' });
    expect(link.getAttribute('href')).toBe(release.htmlUrl);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.queryByRole('button', { name: 'Pull & update' })).toBeNull();
    view.rerender(<AboutPane updates={updatesFor({ ...manual, htmlUrl: 'http://example.com' })} />);
    expect(screen.queryByRole('link', { name: 'View on GitHub' })).toBeNull();
  });

  it('retains available release information beside an error', () => {
    render(<AboutPane updates={{ ...updatesFor({ ...release, restartHost: true }), error: 'Could not check GitHub Releases.' }} />);
    expect(screen.getByRole('alert').textContent).toBe('Could not check GitHub Releases.');
    expect(statuses()).toContain('v1.1.0 is available. The Host will restart.');
    expect(screen.getByRole('button', { name: 'Pull & update' })).toBeTruthy();
  });
});
