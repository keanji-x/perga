import '../../styles/entry.css';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { BootstrapDto } from '../../../../core/api/perga-v1.ts';
import { FOLLOW_INSTALLATION_DEFAULT, type ModelSelection } from '../../../../core/domain/conversation.ts';
import type { ModelCatalog } from '../../../../core/domain/conversation-models.ts';
import type { AgentProvider } from '../../../../core/domain/presentation-types.ts';
import { NewTrackForm } from '../../features/area/new-track/public.tsx';
import { ModelPill } from '../../features/chat/thread/model-pill.tsx';
import type { ModelGroup } from '../../features/chat/thread/model-selection.ts';
import { useState } from '../../ui/state/public.ts';
import { renderAssistantProviderFixture } from './assistant-provider-fixture.tsx';
import { fixtureBootstrap } from './session-contract-fixture.ts';

afterEach(async () => {
  cleanup();
  document.getElementById('root')?.remove();
  await page.viewport(1280, 800);
});

const EFFORTS = [
  { reasoningEffort: 'low', description: '' },
  { reasoningEffort: 'medium', description: '' },
  { reasoningEffort: 'high', description: '' },
];

function catalogEntries(prefix: string, count: number, extra?: { model: string; displayName: string }) {
  const entries = Array.from({ length: count }, (_, i) => ({
    model: `${prefix}-model-${i + 1}`, displayName: `${prefix.toUpperCase()} Model ${i + 1}`,
    description: '', isDefault: i === 0, defaultReasoningEffort: 'medium', supportedReasoningEfforts: EFFORTS,
  }));
  if (extra !== undefined) {
    entries.push({ model: extra.model, displayName: extra.displayName, description: '', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: EFFORTS });
  }
  return entries;
}

function largeBootstrap(): BootstrapDto {
  const bootstrap = fixtureBootstrap(['codex', 'claude', 'acp:opencode']);
  bootstrap.providers[0].modelCatalog = catalogEntries('codex', 13);
  bootstrap.providers[1].modelCatalog = catalogEntries('claude', 12, { model: 'deepseek-r1', displayName: 'DeepSeek R1' });
  bootstrap.providers[2].modelCatalog = catalogEntries('opencode', 12, { model: 'astra-pro', displayName: 'Astra Pro' });
  for (const p of bootstrap.providers) p.models = p.modelCatalog.map((m) => m.model);
  return bootstrap;
}

function smallBootstrap(): BootstrapDto {
  const bootstrap = fixtureBootstrap(['codex', 'claude', 'acp:opencode']);
  bootstrap.providers[0].modelCatalog = catalogEntries('codex', 1);
  bootstrap.providers[0].models = ['codex-model-1'];
  bootstrap.providers[1].modelCatalog = [{ model: 'deepseek-r1', displayName: 'DeepSeek R1', description: '', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: EFFORTS }];
  bootstrap.providers[1].models = ['deepseek-r1'];
  bootstrap.providers[2] = { ...bootstrap.providers[2], available: false, reason: 'OpenCode CLI is not installed', models: [], modelCatalog: [] };
  return bootstrap;
}

function toCatalog(entries: ReturnType<typeof catalogEntries>): ModelCatalog {
  const efforts = EFFORTS.map((e) => ({ reasoning_effort: e.reasoningEffort, description: e.description }));
  return {
    models: entries.map((e) => ({
      id: e.model, model: e.model, resolved_model: null, display_name: e.displayName, description: e.description,
      is_default: e.isDefault, default_reasoning_effort: e.defaultReasoningEffort, supported_reasoning_efforts: efforts,
    })),
    default: { model: entries[0]?.model ?? null, reasoning_effort: 'medium', supported_reasoning_efforts: efforts },
    default_source: 'config_read', source: 'live', fetched_at_ms: 1,
  };
}

function ready(provider: AgentProvider) {
  return { provider, status: 'ready' as const, reason: null, version: null, authentication_method: null, authentication_notice: null, checked_at_ms: 1 };
}

function NewTrackLargeModelForm({ onChange }: Readonly<{ onChange: (next: ModelSelection, provider: AgentProvider) => void }>) {
  const [provider, setProvider] = useState<AgentProvider>('codex');
  const [selection, setSelection] = useState<ModelSelection>(FOLLOW_INSTALLATION_DEFAULT);
  const groups: readonly ModelGroup<AgentProvider>[] = [
    { provider: 'codex', availability: ready('codex'), catalog: toCatalog(catalogEntries('codex', 13)) },
    { provider: 'claude', availability: ready('claude'), catalog: toCatalog(catalogEntries('claude', 12, { model: 'deepseek-r1', displayName: 'DeepSeek R1' })) },
    { provider: 'acp:opencode', availability: ready('acp:opencode'), catalog: toCatalog(catalogEntries('opencode', 12, { model: 'astra-pro', displayName: 'Astra Pro' })) },
  ];
  return (
    <NewTrackForm
      area={{ id: 'work', name: 'Work' }}
      submitting={false} error={null} initialCwd={null} onSubmit={vi.fn()}
      listDirectory={(path) => Promise.resolve({ path: path ?? '/', parent: null, entries: [] })}
      drawer={<div data-testid="draft-attachment-pill">spec-diagram.png</div>}
      modelControls={<ModelPill provider={provider} groups={groups} selection={selection} effortControl="in-menu"
        onChange={(next, nextProvider) => { setProvider(nextProvider); setSelection(next); onChange(next, nextProvider); }} />}
    />
  );
}

it.each([[390, 844], [320, 700]] as const)(
  'searches 40 models on mobile New conversation, bounds keyboard viewport, and reveals effort without scrolling (%ipx)',
  async (width, height) => {
    await page.viewport(width, height);
    const fixture = renderAssistantProviderFixture({ bootstrap: largeBootstrap(), mobile: true });
    await page.getByRole('button', { name: /^Switch conversation,/ }).click();
    await page.getByRole('button', { name: 'New conversation', exact: true }).click();
    const messageBox = page.getByRole('combobox', { name: 'Message' });
    await messageBox.fill('Keep my mobile draft text intact');

    await page.getByRole('button', { name: /^Session model and mode:/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Session model and mode', exact: true });
    await dialog.getByRole('button', { name: /^Change model:/ }).click();
    const search = dialog.getByRole('searchbox', { name: 'Search models', exact: true });
    await expect.element(search).toBeVisible();
    expect(document.activeElement).not.toBe(search.element());
    await expect.element(dialog.getByRole('group', { name: 'Providers' }).getByRole('radio', { name: 'Codex' })).toHaveAttribute('aria-checked', 'true');

    const vv = window.visualViewport;
    const orig = vv ? Object.getOwnPropertyDescriptor(vv, 'height') : undefined;
    try {
      if (vv !== null) {
        Object.defineProperty(vv, 'height', { configurable: true, value: 360 });
        vv.dispatchEvent(new Event('resize'));
      }
      await search.fill('astra');
      const astra = dialog.getByRole('radio', { name: 'Astra Pro', exact: true });
      await expect.element(astra).toBeVisible();
      await expect.element(dialog.getByText('OpenCode', { exact: true })).toBeVisible();
      const cardRect = dialog.element().getBoundingClientRect();
      const searchRect = search.element().getBoundingClientRect();
      const optionRect = astra.element().getBoundingClientRect();
      expect(cardRect.height).toBeLessThanOrEqual(280);
      expect(optionRect.top).toBeGreaterThanOrEqual(searchRect.bottom - 1);
      expect(optionRect.bottom).toBeLessThanOrEqual(cardRect.bottom + 1);
      await astra.click();
    } finally {
      if (vv !== null) {
        if (orig !== undefined) Object.defineProperty(vv, 'height', orig);
        else delete (vv as unknown as Record<string, unknown>).height;
        vv.dispatchEvent(new Event('resize'));
      }
    }

    const effortGroup = dialog.getByRole('radiogroup', { name: 'Reasoning effort', exact: true });
    await expect.element(effortGroup).toBeVisible();
    const dialogRect = dialog.element().getBoundingClientRect();
    const effortRect = effortGroup.element().getBoundingClientRect();
    expect(effortRect.top).toBeGreaterThanOrEqual(dialogRect.top);
    expect(effortRect.bottom).toBeLessThanOrEqual(dialogRect.bottom + 1);

    await effortGroup.getByRole('radio', { name: 'High', exact: true }).click();
    await dialog.getByRole('button', { name: 'Close session model and mode', exact: true }).click();
    await expect.element(messageBox).toHaveTextContent('Keep my mobile draft text intact');
    await messageBox.click();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => fixture.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/sessions')).length).toBe(1);
    expect(fixture.requests.find((r) => r.method === 'POST' && r.path.endsWith('/sessions'))?.body).toMatchObject({
      provider: 'acp:opencode', model: 'astra-pro', reasoningEffort: 'high', prompt: 'Keep my mobile draft text intact',
    });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each([[390, 844], [320, 700]] as const)(
  'searches 40 models on mobile New Track, tunes effort immediately, and preserves draft & attachments (%ipx)',
  async (width, height) => {
    await page.viewport(width, height);
    const onChange = vi.fn();
    const view = render(<NewTrackLargeModelForm onChange={onChange} />);
    try {
      const editor = screen.getByRole('textbox', { name: 'What this track should do' });
      await userEvent.click(editor);
      await userEvent.type(editor, 'Build mobile search flow');
      await page.getByRole('button', { name: /^Model:/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Select model and reasoning effort', exact: true });
      await dialog.getByRole('button', { name: /^Change model:/ }).click();
      const search = dialog.getByRole('searchbox', { name: 'Filter models', exact: true });
      await expect.element(search).toBeVisible();
      expect(document.activeElement).not.toBe(search.element());
      await search.fill('deepseek');
      await dialog.getByRole('radio', { name: /^DeepSeek R1/ }).click();

      const slider = dialog.getByRole('slider', { name: 'Reasoning effort', exact: true });
      await expect.element(slider).toBeVisible();
      const dialogRect = dialog.element().getBoundingClientRect();
      expect(slider.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(dialogRect.bottom + 1);
      (slider.element() as HTMLElement).focus();
      await userEvent.keyboard('{End}{Escape}');
      expect(onChange).toHaveBeenLastCalledWith({ model: 'deepseek-r1', reasoning_effort: 'high' }, 'claude');
      expect(editor.textContent).toBe('Build mobile search flow');
      expect(screen.getByTestId('draft-attachment-pill').textContent).toBe('spec-diagram.png');
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    } finally { view.unmount(); }
  },
);

it.each([
  { label: 'small catalog', bootstrap: smallBootstrap, query: 'deepseek', provider: 'claude', model: 'deepseek-r1' },
  { label: 'large catalog', bootstrap: largeBootstrap, query: 'astra', provider: 'acp:opencode', model: 'astra-pro' },
])('keeps desktop model search always visible with keyboard selection and submits final model & effort ($label)', async ({ bootstrap, query, provider, model }) => {
  await page.viewport(1280, 800);
  const fixture = renderAssistantProviderFixture({ bootstrap: bootstrap(), mobile: false });
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.getByRole('button', { name: /^Model:/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Select model and reasoning effort', exact: true });
  if (dialog.getByRole('button', { name: /^Change model:/ }).query() !== null) {
    await dialog.getByRole('button', { name: /^Change model:/ }).click();
  }
  const search = dialog.getByRole('searchbox', { name: 'Filter models', exact: true });
  await expect.element(search).toBeVisible();
  expect(document.activeElement).toBe(search.element());
  await expect.element(dialog.getByRole('radio', { name: /^Default/ })).toBeVisible();
  if (query === 'deepseek') {
    await search.fill('opencode');
    await expect.element(dialog.getByText('OpenCode CLI is not installed', { exact: false })).toBeVisible();
    await dialog.getByRole('button', { name: 'Clear search', exact: true }).click();
  }
  await userEvent.keyboard(`${query}{ArrowDown}{Enter}`);
  await expect.element(dialog.getByRole('slider', { name: 'Reasoning effort', exact: true })).toBeVisible();
  await userEvent.keyboard('{End}{Escape}');

  await page.getByRole('combobox', { name: 'Message' }).fill(`Desktop send ${query}`);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => fixture.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/sessions')).length).toBe(1);
  expect(fixture.requests.find((r) => r.method === 'POST' && r.path.endsWith('/sessions'))?.body).toMatchObject({
    provider, model, reasoningEffort: 'high', prompt: `Desktop send ${query}`,
  });
});
