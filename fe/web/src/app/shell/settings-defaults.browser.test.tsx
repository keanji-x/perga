import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import '../../styles/entry.css';
import type { CreateTrackRequest, PatchSettingsRequestDto, SettingsSnapshotDto } from '../../../../core/api/generated/wire.ts';
import type { ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import type { SettingsSection } from '../../features/settings/navigation.tsx';
import { CurrentUserScope } from '../auth/current-user.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { SystemUpgradeProvider } from '../providers/connection-status.tsx';
import { SystemUpgradeMonitor } from '../providers/system-upgrade.tsx';
import { createAppRouter } from '../router/public.tsx';
import { fixtureBootstrap } from '../router/session-contract-fixture.ts';
import { ThemeProvider, type ResolvedTheme } from '../theme/public.tsx';

const PROVIDER = 'planners.default_provider';
const MODELS = 'planners.default_models';
const COMPACTION = 'sessions.auto_compaction_percent';
const TIMEOUT = 'sessions.idle_timeout_minutes';

afterEach(() => { cleanup(); delete document.documentElement.dataset.theme; });

function openSettings(theme: ResolvedTheme, {
  section = 'planners', rejectTimeout = false, acknowledgeSave, codexReady = true, auditProviders = false, models, hostModel, holdSettings, workAccount = false, efforts = false, remoteRecheck,
}: {
  section?: SettingsSection;
  rejectTimeout?: boolean;
  acknowledgeSave?: (snapshot: SettingsSnapshotDto) => Promise<ApiTransportResponse>;
  codexReady?: boolean;
  auditProviders?: boolean;
  models?: { targetId: string; provider: string; model: string }[];
  hostModel?: string;
  holdSettings?: Promise<void>;
  workAccount?: boolean;
  efforts?: boolean;
  remoteRecheck?: Promise<ApiTransportResponse>;
} = {}) {
  const patches: PatchSettingsRequestDto[] = [];
  const creates: CreateTrackRequest[] = [];
  let snapshot: SettingsSnapshotDto = {
    rev: 21,
    sections: [{ id: 'planners', label: 'Planners', description: null }],
    fields: [
      { key: PROVIDER, section: 'planners', label: 'Default provider',
        description: 'Used when creating a Track without a selected provider.', control: 'select', valueType: 'string',
        defaultValue: 'codex', min: null, max: null, unit: null,
        options: [{ value: 'codex', label: 'codex' }, { value: 'claude', label: 'claude' }] },
      { key: COMPACTION, section: 'planners', label: 'Automatic compaction',
        description: 'Compact a session after a turn when context usage reaches this threshold.',
        control: 'segmented', valueType: 'integer', defaultValue: 80, min: 50, max: 95, unit: '%',
        options: [{ value: '70', label: '70%' }, { value: '80', label: '80%' }, { value: '90', label: '90%' }] },
      { key: TIMEOUT, section: 'planners', label: 'Session idle timeout',
        description: 'Close idle session runtimes after this interval.', control: 'select', valueType: 'integer',
        defaultValue: 15, min: 5, max: 240, unit: 'min',
        options: [{ value: '5', label: '5 min' }, { value: '15', label: '15 min' }, { value: '30', label: '30 min' },
          { value: '60', label: '1 hr' }, { value: '120', label: '2 hr' }] },
    ],
    values: { [PROVIDER]: 'codex', [COMPACTION]: 85, [TIMEOUT]: 45, ...(models && { [MODELS]: models }) },
    hostDefaultModel: hostModel ? { provider: 'codex', model: hostModel } : null,
  };
  const ok = (body: unknown) => Promise.resolve({ status: 200, statusText: 'OK', body });
  const bootstrap = fixtureBootstrap(['codex', 'claude']);
  if (models) {
    bootstrap.providers[0].modelCatalog = ['GPT-6.3-Astra', 'GPT-6-Sol', 'GPT-6-Astra'].map(displayName => ({
      model: displayName.toLowerCase(), displayName, description: '', isDefault: displayName === 'GPT-6-Astra',
      defaultReasoningEffort: efforts && displayName === 'GPT-6.3-Astra' ? 'high' : null,
      supportedReasoningEfforts: efforts && displayName === 'GPT-6.3-Astra' ? [
        { reasoningEffort: 'low', description: '' }, { reasoningEffort: 'high', description: '' },
      ] : [],
    }));
    bootstrap.providers[1].models = ['Opus', 'Sonnet'];
    if (workAccount) bootstrap.providers.push({ ...bootstrap.providers[0], provider: 'codex@work' });
  }
  if (auditProviders) bootstrap.providers = [
    { provider: 'codex', available: true, version: 'codex-cli 0.172.0', reason: null },
    { provider: 'claude', available: true, version: '2.1.280 (Claude Code)', reason: null },
    { provider: 'acp:antigravity', available: true, version: '1.5.20', reason: null },
    { provider: 'acp:opencode', available: true, version: 'opencode v2.1.4', reason: null },
    { provider: 'dsh', available: false, version: null, reason: 'not_found' },
  ].map(provider => ({ ...provider, supportsFork: false, models: [], modelCatalog: [], permissionModes: [] }));
  if (!codexReady) Object.assign(bootstrap.providers[0], { available: false, reason: 'Codex is unavailable.' });
  const transport: ApiTransportPort = {
    send(request) {
      if (request.path === '/api/v1/settings') {
        if (request.method === 'PATCH') {
          const change = request.body as PatchSettingsRequestDto;
          patches.push(change);
          if (rejectTimeout && TIMEOUT in change.patch) return Promise.resolve({ status: 400, statusText: 'Bad Request',
            body: { code: 'invalid_argument', field: TIMEOUT, error: 'This interval is unavailable.' } });
          snapshot = { ...snapshot, rev: snapshot.rev + 1, values: { ...snapshot.values, ...change.patch } };
          if (acknowledgeSave !== undefined) return acknowledgeSave(snapshot);
        }
        return holdSettings ? holdSettings.then(() => ok(snapshot)) : ok(snapshot);
      }
      if (models && request.path === '/api/v1/targets') return ok([
        { id: 'local', label: 'Local', isDefault: true, destination: null, kind: 'local', removable: false },
        { id: 'remote', label: 'Build server', isDefault: false, destination: null, kind: 'ssh', removable: false },
      ]);
      if (remoteRecheck && request.path === '/api/v1/targets/remote/providers?refresh=true') return remoteRecheck;
      if (models && request.path.startsWith('/api/v1/targets/remote/providers')) return ok(bootstrap.providers);
      if (request.path === '/api/v1/areas') return ok([
        ...(models ? [{ id: 'docs', name: 'Docs', color: '#5B8DEF', sortOrder: 2, kind: 'user', createdAtMs: 1, updatedAtMs: 1 }] : []),
        { id: 'work', name: 'Work', color: '#5B8DEF', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 },
      ]);
      if (request.path === '/api/v1/system/info') return ok({
        releaseId: 'v0.18.2', webBuildId: 'web-9a2c38f', hostBuildId: 'host-234ae61',
        bridgeBuildId: 'bridge-90e32ac', schemaVersion: 11, draining: false, activeDispatches: 0,
      });
      if (request.path === '/api/v1/tracks' && request.method === 'POST') {
        creates.push(request.body as CreateTrackRequest);
        return new Promise(() => undefined);
      }
      if (request.path.includes('/workspace-options')) return ok({
        defaultId: 'direct', options: [{ id: 'direct', label: 'Direct folder', description: 'Use this folder' }],
      });
      return ok(request.path.startsWith('/api/v1/bootstrap') ? bootstrap : []);
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unauth = createUnauthorizedChannel({ enqueue: task => task() });
  const router = createAppRouter({ transport, unauthorized: unauth, client,
    prepareReport: prepareReportDocument });
  router.update({ history: createMemoryHistory({ initialEntries: [`/settings/${section}`] }) });
  render(<QueryClientProvider client={client}>
    <ThemeProvider storage={{ getItem: () => theme, setItem: () => undefined }}>
      <CurrentUserScope value={{ mode: 'owner', username: 'mira', displayName: 'Mira', role: 'owner',
        userId: 'test-owner', sessionId: 'test-session', expiresAtMs: 2_000_000_000_000 }}>
        <SystemUpgradeProvider>
          {section === 'about' && <SystemUpgradeMonitor transport={transport} unauthorized={unauth} />}
          <RouterProvider router={router} />
        </SystemUpgradeProvider>
      </CurrentUserScope>
    </ThemeProvider>
  </QueryClientProvider>);
  return { patches, creates, router, client };
}

it('keeps the desktop dialog and navigation rail in place across all settings sections', async () => {
  await page.viewport(1280, 800);
  openSettings('light', { section: 'appearance', auditProviders: true });
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  const nav = dialog.getByRole('navigation', { name: 'Settings sections' });
  await expect.element(dialog.getByRole('region', { name: 'Display' })).toBeVisible();
  const panel = dialog.element().firstElementChild!;
  await Promise.all(panel.getAnimations().map(animation => animation.finished));
  const start = panel.getBoundingClientRect();
  const rail = nav.element().getBoundingClientRect();
  const { container } = render(<div hidden style={{ boxShadow: 'var(--shadow-sheet)' }} />);
  const sheetShadow = getComputedStyle(container.firstElementChild!).boxShadow;

  for (const [section, region] of [['Planners', 'Providers'], ['Account', 'Security'], ['About', 'Updates'], ['Appearance', 'Display']]) {
    const link = nav.getByRole('button', { name: section, exact: true });
    await link.click();
    await expect.element(dialog.getByRole('region', { name: region })).toBeVisible();
    await expect.element(link).toHaveAttribute('aria-current', 'page');
    expect(getComputedStyle(link.element()).boxShadow).toBe(sheetShadow);
    const frame = panel.getBoundingClientRect();
    expect(frame.height, section).toBeCloseTo(start.height, 0);
    expect(frame.top, section).toBeCloseTo(start.top, 0);
    const currentRail = nav.element().getBoundingClientRect();
    expect(currentRail.top, section).toBeCloseTo(rail.top, 0);
    expect(currentRail.left, section).toBeCloseTo(rail.left, 0);
  }
});

it.each([
  { theme: 'light', width: 1280, height: 800 },
  { theme: 'dark', width: 1280, height: 800 },
  { theme: 'light', width: 390, height: 844 },
] as const)(
  'renders $theme defaults above the provider checks at $width×$height with the saved TOML values', async ({ theme, width, height }) => {
    await page.viewport(width, height);
    const { patches } = openSettings(theme, { auditProviders: true });
    const defaults = page.getByRole('region', { name: 'Defaults' });
    const providers = page.getByRole('region', { name: 'Providers' });
    const timeout = defaults.getByRole('combobox', { name: 'Session idle timeout' });
    await expect.element(timeout).toHaveTextContent('45 min');
    await expect.element(defaults.getByRole('radio', { name: '85%' })).toHaveAttribute('aria-checked', 'true');
    await expect.element(providers.getByRole('button', { name: 'Recheck planners' })).toBeVisible();

    const dialog = page.getByRole('dialog', { name: 'Settings' });
    const panel = dialog.element().firstElementChild!;
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
    expect(defaults.element().getBoundingClientRect().bottom).toBeLessThan(providers.element().getBoundingClientRect().top);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const controlWidth = timeout.element().parentElement!.getBoundingClientRect().width;
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const expectedWidth = width === 390 ? defaults.element().getBoundingClientRect().width : 10.5 * rootFontSize;
    expect(controlWidth).toBeCloseTo(expectedWidth, 0);
    expect(patches).toEqual([]);

    const rows = providers.getByRole('listitem').elements();
    expect(rows).toHaveLength(5);
    for (const [name, status] of [['Antigravity (agy)', 'Ready'], ['DeepSeek Harness (DSH)', 'Unavailable']]) {
      const row = providers.getByRole('listitem').filter({ hasText: name });
      const nameRect = row.getByText(name, { exact: true }).element().getBoundingClientRect();
      const statusText = row.getByText(status, { exact: true }).element();
      const statusRect = statusText.closest('[data-nc-status-tone]')!.getBoundingClientRect();
      expect(nameRect.right, name).toBeLessThan(statusRect.left);
    }
    for (const version of ['codex-cli 0.172.0', '2.1.280 (Claude Code)', '1.5.20', 'opencode v2.1.4']) {
      await expect.element(providers.getByText(version, { exact: true })).toBeVisible();
    }
    const outage = providers.getByText(/^not_found — A track can still be created/);
    await expect.element(outage).toBeVisible();
    for (const row of rows) {
      const style = getComputedStyle(row);
      expect(style.borderTopLeftRadius).toBe('0px');
      if (row !== rows[0]) expect(style.borderBlockStartWidth).toBe('1px');
      const icon = row.querySelector('svg')!.getBoundingClientRect();
      expect(icon.width).toBeCloseTo(16, 0);
      expect(Math.abs(icon.width - icon.height)).toBeLessThanOrEqual(1);
    }
    await dialog.screenshot({
      path: `../../../../test-results/settings-unified/planners-${theme}-${width}.png`,
    });
    const frame = panel.getBoundingClientRect();
    if (width === 1280 && providers.element().getBoundingClientRect().bottom > frame.bottom) {
      providers.element().scrollIntoView({ block: 'end', behavior: 'instant' });
      const providerBounds = providers.element().getBoundingClientRect();
      expect(providerBounds.top).toBeGreaterThan(frame.top);
      expect(providerBounds.bottom).toBeLessThanOrEqual(frame.bottom);
      await dialog.screenshot({
        path: `../../../../test-results/settings-unified/planners-providers-${theme}-${width}.png`,
      });
    }
    expect(outage.element().getBoundingClientRect().bottom).toBeLessThan(frame.bottom);
    await timeout.click();
    await expect.element(page.getByRole('option', { name: '45 min' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Escape}');
    await expect.element(timeout).toHaveFocus();
  },
);

it.each([
  { section: 'account', theme: 'light' },
  { section: 'account', theme: 'dark' },
  { section: 'appearance', theme: 'light' },
  { section: 'about', theme: 'light' },
  { section: 'about', theme: 'dark' },
] as const)('captures the $theme $section settings dialog', async ({ section, theme }) => {
  await page.viewport(1280, 800);
  openSettings(theme, { section });
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  if (section === 'appearance') {
    await expect.element(dialog.getByRole('region', { name: 'Display' }).getByRole('radiogroup', { name: 'Theme' })).toBeVisible();
  } else if (section === 'account') {
    await expect.element(dialog.getByRole('region', { name: 'Profile' }).getByText('Mira', { exact: true })).toBeVisible();
    await expect.element(dialog.getByRole('region', { name: 'Security' }).getByText('perga auth passwd')).toBeVisible();
  } else {
    await expect.element(dialog.getByRole('button', { name: 'Check for updates' })).toBeVisible();
    await expect.element(dialog.getByRole('region', { name: 'Build' }).getByText('v0.18.2')).toBeVisible();
    await expect.element(dialog.getByRole('region', { name: 'Runtime' }).getByText('Active', { exact: true })).toBeVisible();
  }
  await Promise.all(dialog.element().firstElementChild!.getAnimations().map(animation => animation.finished));
  await dialog.screenshot({ path: `../../../../test-results/settings-unified/${section}-${theme}-1280.png` });
});

it('saves one typed field on selection and reports a rejected edit alongside the other defaults', async () => {
  await page.viewport(1280, 800);
  const { patches } = openSettings('light', { rejectTimeout: true });
  const defaults = page.getByRole('region', { name: 'Defaults' });
  const provider = defaults.getByRole('combobox', { name: 'Default provider' });
  await expect.element(provider).toHaveTextContent('codex');
  await provider.click();
  await page.getByRole('option', { name: 'claude', exact: true }).click();
  await expect.element(provider).toHaveTextContent('claude');
  await expect.element(defaults.getByRole('radio', { name: '85%' })).toHaveAttribute('aria-checked', 'true');

  const timeout = defaults.getByRole('combobox', { name: 'Session idle timeout' });
  await expect.element(timeout).toHaveTextContent('45 min');
  await timeout.click();
  await page.getByRole('option', { name: '30 min' }).click();
  await expect.element(defaults.getByRole('alert')).toHaveTextContent('Could not save the setting. This interval is unavailable.');
  await expect.element(timeout).toHaveTextContent('45 min');
  expect(patches).toEqual([
    { expectedRev: 21, patch: { [PROVIDER]: 'claude' } },
    { expectedRev: 22, patch: { [TIMEOUT]: 30 } },
  ]);
});

it.each([
  { scenario: 'the first ready provider when stock Codex is unavailable', codexReady: false },
  { scenario: 'the newly saved Claude default when both providers are ready', codexReady: true },
])('shows and submits $scenario for an untouched New Track draft', async ({ codexReady }) => {
  await page.viewport(1280, 800);
  const { creates, router } = openSettings('light', { codexReady });
  const provider = page.getByRole('combobox', { name: 'Default provider' });
  await expect.element(provider).toHaveTextContent('codex');
  if (codexReady) {
    await provider.click();
    await page.getByRole('option', { name: 'claude', exact: true }).click();
    await expect.element(provider).toHaveTextContent('claude');
  }

  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await expect.element(page.getByRole('button', { name: 'Model: Claude Default' })).toBeVisible();
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Plan the release');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => creates.length).toBe(1);
  expect(creates[0]).toMatchObject({ provider: 'claude' });
});

it('reconciles an unconfirmed save before the next edit', async () => {
  await page.viewport(1280, 800);
  const { patches } = openSettings('light', {
    acknowledgeSave: snapshot => Promise.resolve({
      status: 200, statusText: 'OK', body: snapshot.rev === 22 ? {} : snapshot,
    }),
  });
  const provider = page.getByRole('combobox', { name: 'Default provider' });
  await expect.element(provider).toHaveTextContent('codex');
  await provider.click();
  await page.getByRole('option', { name: 'claude', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Could not confirm the save.');
  await expect.element(provider).toHaveTextContent('claude');
  const timeout = page.getByRole('combobox', { name: 'Session idle timeout' });
  await timeout.click();
  await page.getByRole('option', { name: '30 min' }).click();
  await expect.element(timeout).toHaveTextContent('30 min');
  expect(patches.map(patch => patch.expectedRev)).toEqual([21, 22]);
});

it('keeps keyboard focus on the provider selector during and after a pending save', async () => {
  await page.viewport(1280, 800);
  let releaseSave!: () => void;
  const pending = new Promise<void>(resolve => { releaseSave = resolve; });
  const { patches } = openSettings('light', {
    acknowledgeSave: async snapshot => {
      await pending;
      return { status: 200, statusText: 'OK', body: snapshot };
    },
  });
  const provider = page.getByRole('combobox', { name: 'Default provider' });
  await provider.click();
  await userEvent.keyboard('{ArrowDown}{Enter}');
  await expect.poll(() => patches.length).toBe(1);
  await expect.element(provider).toHaveAttribute('aria-disabled', 'true');
  await expect.element(provider).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(provider).toHaveAttribute('aria-expanded', 'false');

  releaseSave();
  await expect.element(provider).toHaveTextContent('claude');
  await expect.element(provider).toHaveFocus();
});

it('keeps defaults separate by target and account and sends a temporary pick only for this draft', async () => {
  await page.viewport(1280, 800);
  const remote = { provider: 'codex', targetId: 'remote', model: 'gpt-6-sol' };
  const account = { provider: 'codex@work', targetId: 'local', model: 'other' };
  const local = { provider: 'codex', targetId: 'local', model: 'gpt-6.3-astra' };
  const { patches, creates, router } = openSettings('light', { models: [remote, account] });
  const control = page.getByRole('combobox', { name: 'Codex default model' });
  await expect.element(control).toHaveTextContent('Follow Codex');
  await control.click();
  await page.getByRole('option', { name: 'GPT-6.3-Astra' }).click();
  await expect.element(control).toHaveTextContent('GPT-6.3-Astra');
  expect(patches).toEqual([{ expectedRev: 21, patch: { [MODELS]: [local, account, remote] } }]);
  await page.getByRole('combobox', { name: 'Execution target' }).click();
  await page.getByRole('option', { name: 'Build server' }).click();
  await expect.element(control).toHaveTextContent('GPT-6-Sol');
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: 'Model: Codex GPT-6.3-Astra' }).click();
  await page.getByRole('radio', { name: 'GPT-6-Sol' }).click();
  await page.getByRole('button', { name: 'Model: Codex GPT-6-Sol' }).click();
  await expect.element(page.getByRole('radio', { name: /GPT-6.3-Astra.*Perga default/ })).toHaveAttribute('aria-checked', 'false');
  await expect.element(page.getByRole('radio', { name: /GPT-6-Sol/ })).toHaveAttribute('aria-checked', 'true');
  await userEvent.keyboard('{Escape}');
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Review release notes');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => creates[0]?.model).toBe('gpt-6-sol');
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'docs' } });
  await expect.element(page.getByRole('button', { name: 'Model: Codex GPT-6.3-Astra' })).toBeVisible();
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Write a test plan');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => creates[1]?.model).toBe('gpt-6.3-astra');
  expect(creates[1]).not.toHaveProperty('reasoningEffort');
  expect(patches).toHaveLength(1);
});

async function openDefaultOptionsWithKeyboard() {
  await userEvent.keyboard('{Enter}');
  const action = page.getByRole('menuitem', { name: 'Use and set as default' });
  await expect.element(action).toBeVisible();
  await expect.element(action).toHaveFocus();
}

it.each([1280, 390])('sets, undoes and removes a model default in the picker at %ipx', async width => {
  await page.viewport(width, 844);
  const { patches, router } = openSettings('light', { models: [] });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: /^Model: Codex GPT-6-Astra/ }).click();
  const options = page.getByRole('button', { name: 'Default options for GPT-6.3-Astra' });
  if (width > 600) {
    await page.getByRole('searchbox', { name: 'Filter models' }).fill('6.3');
    await expect.element(options).toBeVisible();
    options.element().focus();
    await openDefaultOptionsWithKeyboard();
    await userEvent.keyboard('{Escape}');
    await expect.element(options).toHaveFocus();
    await openDefaultOptionsWithKeyboard();
    await userEvent.keyboard('{Enter}');
  } else {
    await options.click();
    await page.getByRole('menuitem', { name: 'Use and set as default' }).click();
  }
  const trigger = page.getByRole('button', { name: 'Model: Codex GPT-6.3-Astra' });
  await expect.element(trigger).toBeVisible();
  if (width > 600) await expect.element(trigger).toHaveFocus();
  await page.getByRole('button', { name: 'Undo' }).click();
  const saved = [{ targetId: 'local', provider: 'codex', model: 'gpt-6.3-astra' }];
  await expect.poll(() => patches.map(patch => patch.patch[MODELS])).toEqual([saved, []]);
  await trigger.click();
  await options.click();
  await page.getByRole('menuitem', { name: 'Use and set as default' }).click();
  await expect.element(page.getByRole('button', { name: 'Undo' })).toBeVisible();
  await trigger.click();
  await options.click();
  await page.getByRole('menuitem', { name: 'Remove default' }).click();
  await expect.poll(() => patches.map(patch => patch.patch[MODELS])).toEqual([saved, [], saved, []]);
});

it('blocks retired models until an explicit pick and leaves the Host default implicit on the wire', async () => {
  await page.viewport(1280, 800);
  const { patches, creates, router } = openSettings('dark', {
    models: [{ provider: 'codex', targetId: 'local', model: 'retired' }], hostModel: 'gpt-6-sol',
  });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Review changes');
  await expect.element(page.getByText('retired is unavailable for Codex.')).toBeVisible();
  const create = page.getByRole('button', { name: 'Create track' });
  await expect.element(create).toBeDisabled();
  await page.getByRole('button', { name: 'Model: Codex retired' }).click();
  await page.getByRole('radio', { name: /Host default.*gpt-6-sol/ }).click();
  await expect.element(page.getByRole('button', { name: /Model: Codex GPT-6-Sol.*Host default/ })).toBeVisible();
  await create.click();
  await expect.poll(() => creates.length).toBe(1);
  expect(creates[0]).not.toHaveProperty('model');
  expect(patches).toEqual([]);
});

it('uses a named account’s marked default when switching, without writing another preference', async () => {
  await page.viewport(1280, 800);
  const choice = { provider: 'codex@work', targetId: 'local', model: 'gpt-6.3-astra' };
  const { client, creates, patches, router } = openSettings('light', { models: [choice], workAccount: true });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: /^Model: Codex GPT-6-Astra/ }).click();
  await page.getByRole('group', { name: 'Accounts' }).getByRole('button', { name: 'work' }).click();
  await page.getByRole('radio', { name: /GPT-6.3-Astra.*Perga default/ }).click();
  await expect.element(page.getByRole('button', { name: /Model: Codex · work GPT-6.3-Astra/ })).toBeVisible();
  client.setQueryData(queryKeys.appSettings(), (data: SettingsSnapshotDto | undefined) => data && {
    ...data, rev: 22, values: { ...data.values, [MODELS]: [{ ...choice, model: 'gpt-6-sol' }] },
  });
  await expect.element(page.getByRole('button', { name: /Model: Codex · work GPT-6-Sol/ })).toBeVisible();
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Plan a demo');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => creates[0]).toMatchObject({ provider: 'codex@work', executionTargetId: 'local', model: 'gpt-6-sol' });
  expect(patches).toHaveLength(0);
});

it('keeps explicit Follow while waiting for a Host override and a saved preference', async () => {
  await page.viewport(1280, 800);
  let release!: () => void;
  const holdSettings = new Promise<void>(resolve => { release = resolve; });
  const { creates, router } = openSettings('light', {
    models: [{ provider: 'codex', targetId: 'local', model: 'gpt-6.3-astra' }],
    hostModel: 'gpt-6-sol', holdSettings,
  });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: 'Model: Codex Default', exact: true }).click();
  await page.getByRole('group', { name: 'Models' }).getByRole('radio', { name: /^Default/ }).click();
  release();
  await expect.element(page.getByRole('button', { name: /Model: Codex GPT-6-Sol.*Host default/ })).toBeVisible();
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Review changes');
  await page.getByRole('button', { name: 'Create track' }).click();
  await expect.poll(() => creates.length).toBe(1);
  expect(creates[0]).not.toHaveProperty('model');
});

it('keeps keyboard focus on the effort slider after setting a default without pinning effort', async () => {
  await page.viewport(1280, 800);
  const { patches, router } = openSettings('light', { models: [], efforts: true });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: /^Model: Codex GPT-6-Astra/ }).click();
  const more = page.getByRole('button', { name: 'Default options for GPT-6.3-Astra' });
  await expect.element(more).toBeVisible();
  more.element().focus();
  await openDefaultOptionsWithKeyboard();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('slider', { name: 'Reasoning effort' })).toHaveFocus();
  await userEvent.keyboard('{Home}{Escape}');
  expect(patches.map(patch => patch.patch[MODELS])).toEqual([[{ targetId: 'local', provider: 'codex', model: 'gpt-6.3-astra' }]]);
});

it('can clear and undo a stale default without leaving the draft', async () => {
  await page.viewport(390, 844);
  const choice = { targetId: 'local', provider: 'codex', model: 'retired' };
  const { patches, router } = openSettings('dark', { models: [choice] });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: 'Remove default' }).click();
  await expect.element(page.getByRole('button', { name: /^Model: Codex GPT-6-Astra/ })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.element(page.getByRole('button', { name: 'Remove default' })).toBeVisible();
  expect(patches.map(patch => patch.patch[MODELS])).toEqual([[], [choice]]);
});

it('isolates a remote recheck failure from the local provider list', async () => {
  await page.viewport(1280, 800);
  openSettings('light', { models: [], remoteRecheck: Promise.resolve({
    status: 400, statusText: 'Bad Request', body: { code: 'invalid_argument', error: 'Remote check failed.' },
  }) });
  const target = page.getByRole('combobox', { name: 'Execution target' });
  await target.click();
  await page.getByRole('option', { name: 'Build server' }).click();
  await expect.element(target).toHaveTextContent('Build server');
  await page.getByRole('button', { name: 'Recheck planners' }).click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await target.click();
  await page.getByRole('option', { name: 'Local' }).click();
  await expect.element(target).toHaveTextContent('Local');
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
});

it('allows dismissing a failed save while keeping the explicitly selected model', async () => {
  await page.viewport(1280, 800);
  const { router } = openSettings('light', {
    models: [], acknowledgeSave: () => Promise.resolve({ status: 409, statusText: 'Conflict', body: { code: 'conflict', error: 'Stale' } }),
  });
  await router.navigate({ to: '/area/$areaId/new', params: { areaId: 'work' } });
  await page.getByRole('button', { name: /^Model: Codex GPT-6-Astra/ }).click();
  await page.getByRole('button', { name: 'Default options for GPT-6.3-Astra' }).click();
  await page.getByRole('menuitem', { name: 'Use and set as default' }).click();
  await page.getByRole('button', { name: /^Dismiss Settings changed/ }).click();
  await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Model: Codex GPT-6.3-Astra' })).toBeVisible();
});
