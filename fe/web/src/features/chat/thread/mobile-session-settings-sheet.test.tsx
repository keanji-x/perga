import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FOLLOW_INSTALLATION_DEFAULT } from '../../../../../core/domain/conversation.ts';
import type { ModelCatalog } from '../../../../../core/domain/conversation-models.ts';
import type { ModelGroup } from './model-selection.ts';
import { MobileSessionSettingsControl } from './mobile-session-settings-sheet.tsx';

afterEach(cleanup);

function makeCatalog(prefix: string, count: number, extras: ModelCatalog['models'] = []): ModelCatalog {
  const efforts = [
    { reasoning_effort: 'low', description: null },
    { reasoning_effort: 'medium', description: null },
    { reasoning_effort: 'high', description: null },
  ];
  const models = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-model-${i + 1}`, model: `${prefix}-model-${i + 1}`, resolved_model: null,
    display_name: `${prefix.toUpperCase()} Model ${i + 1}`, description: '', is_default: i === 0,
    default_reasoning_effort: 'medium', supported_reasoning_efforts: efforts,
  }));
  return {
    models: [...models, ...extras],
    default: { model: models[0]?.model ?? null, reasoning_effort: 'medium', supported_reasoning_efforts: efforts },
    default_source: 'config_read', source: 'live', fetched_at_ms: 1,
  };
}

it('shows the route of same-named models in the mobile picker', () => {
  const models = ['deepseek-official/deepseek-v4-flash', 'custom-gateway/deepseek-v4-flash'];
  const groups: ModelGroup[] = [{
    provider: 'dsh',
    availability: null,
    catalog: {
      models: models.map(model => ({ id: model, model, display_name: 'DeepSeek V4.1 Flash', description: '',
        resolved_model: null, is_default: false, supported_reasoning_efforts: [], default_reasoning_effort: null })),
      default: { model: null, reasoning_effort: null, supported_reasoning_efforts: null },
      default_source: 'unknown', source: 'live', fetched_at_ms: 1,
    },
  }];
  const onChangeModel = vi.fn();
  const props = { groups, onChangeModel, provider: 'dsh' };
  const { rerender } = render(<MobileSessionSettingsControl {...props} selection={FOLLOW_INSTALLATION_DEFAULT} />);
  fireEvent.click(screen.getByRole('button', { name: /^Session model and mode:/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Change model:/ }));

  expect(screen.getByRole('radio', { name: /^DeepSeek V4\.1 Flash.*deepseek-official\/deepseek-v4-flash/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: /^DeepSeek V4\.1 Flash.*custom-gateway\/deepseek-v4-flash/ }));
  expect(onChangeModel).toHaveBeenCalledExactlyOnceWith({ model: models[1], reasoning_effort: null }, 'dsh');
  rerender(<MobileSessionSettingsControl {...props} selection={{ model: models[1], reasoning_effort: null }} />);
  expect(screen.getByRole('button', { name: 'Session model and mode: DeepSeek V4.1 Flash · custom-gateway' })).toBeTruthy();
});

it('exposes Claude effort only after switching a Codex draft to Claude', () => {
  const groups: ModelGroup[] = [{
    provider: 'claude',
    availability: null,
    selectionProblem: null,
    catalog: {
      models: [],
      default: {
        model: 'claude-sonnet',
        reasoning_effort: 'high',
        supported_reasoning_efforts: [{ reasoning_effort: 'high', description: null }],
      },
      default_source: 'claude_cli', source: 'live', fetched_at_ms: 1,
    },
  }];
  const onChangeModel = vi.fn();
  const props = { groups, selection: FOLLOW_INSTALLATION_DEFAULT, onChangeModel };
  const { rerender } = render(<MobileSessionSettingsControl {...props} provider="codex" />);
  const trigger = screen.getByRole('button', { name: /^Session model and mode:/ });
  fireEvent.click(trigger);
  expect(screen.queryByRole('radiogroup', { name: 'Reasoning effort' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Session model and mode: Default' })).toBe(trigger);
  expect(onChangeModel).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: /^Change model:/ }));
  fireEvent.click(screen.getByRole('radio', { name: /^Default/ }));
  expect(onChangeModel).toHaveBeenCalledExactlyOnceWith(FOLLOW_INSTALLATION_DEFAULT, 'claude');
  rerender(<MobileSessionSettingsControl {...props} provider="claude" />);
  fireEvent.click(screen.getByRole('radio', { name: 'High' }));
  expect(onChangeModel).toHaveBeenLastCalledWith({ model: null, reasoning_effort: 'high' }, 'claude');
});

it('explains alternate providers before selection and preserves their model admission', () => {
  const groups: ModelGroup[] = [
    { provider: 'acp:opencode', catalog: null, availability: null, selectionProblem: null },
    { provider: 'claude', catalog: null, availability: null, selectionProblem: 'Sign in before sending.' },
    { provider: 'codex', catalog: null, selectionProblem: null, availability: {
      provider: 'codex', status: 'unavailable', reason: 'Account read failed.',
      version: null, authentication_method: null, authentication_notice: null, checked_at_ms: 1,
    } },
  ];
  const onChangeModel = vi.fn();
  render(<MobileSessionSettingsControl groups={groups} provider="acp:opencode" selection={FOLLOW_INSTALLATION_DEFAULT}
    onChangeModel={onChangeModel} />);
  fireEvent.click(screen.getByRole('button', { name: /^Session model and mode:/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Change model:/ }));

  const providers = within(screen.getByRole('group', { name: 'Providers' }));
  fireEvent.click(providers.getByRole('radio', { name: 'Claude' }));
  expect(screen.getByRole('note').textContent).toContain('Sign in before sending.');
  expect(within(screen.getByRole('group', { name: 'Models' })).queryByRole('radio', { name: /^Default/ })).toBeNull();

  fireEvent.click(providers.getByRole('radio', { name: 'Codex' }));
  expect(screen.getByRole('note').textContent).toContain('Account read failed.');
  expect(within(screen.getByRole('group', { name: 'Models' })).getByRole('radio', { name: /^Default/ }).hasAttribute('disabled')).toBe(false);
  expect(onChangeModel).not.toHaveBeenCalled();
});

it('opens the picker when the only content is a blocked alternate provider notice', () => {
  render(<MobileSessionSettingsControl provider="codex" selection={FOLLOW_INSTALLATION_DEFAULT} onChangeModel={vi.fn()}
    groups={[{ provider: 'claude', catalog: null, availability: null, selectionProblem: 'Sign in before sending.' }]} />);
  const trigger = screen.getByRole('button', { name: /^Session model and mode:/ });
  expect(trigger.hasAttribute('disabled')).toBe(false);
  fireEvent.click(trigger);
  expect(screen.getByRole('note').textContent).toBe('Sign in before sending.');
});

it.each(['acp:opencode', 'oar:opencode', 'oar:acp:opencode'])('shows the source of OpenCode choices and the active model (%s)', (provider) => {
  const groups: ModelGroup[] = [{ provider, availability: null, catalog: {
    models: [
      ['0g/kimi-k3', 'Kimi K3'], ['pojia/kimi-k3', 'Kimi K3'], ['pojia/kimi-k3.1-pro', 'Kimi K3.1 Pro'],
    ].map(([model, display_name]) => ({
      id: model, model, display_name, resolved_model: null, description: '',
      is_default: false, supported_reasoning_efforts: [], default_reasoning_effort: null,
    })),
    default: { model: '0g/kimi-k3', reasoning_effort: null, supported_reasoning_efforts: null },
    default_source: 'config_read', source: 'live', fetched_at_ms: 1,
  } }];
  const onChangeModel = vi.fn();
  render(<MobileSessionSettingsControl provider={provider} groups={groups} onChangeModel={onChangeModel}
    selection={FOLLOW_INSTALLATION_DEFAULT} />);
  fireEvent.click(screen.getByRole('button', { name: 'Session model and mode: Kimi K3 · 0g' }));
  fireEvent.click(screen.getByRole('button', { name: /^Change model: Kimi K3 · 0g,/ }));
  expect(screen.getByRole('radio', { name: /Default.*Kimi K3 · 0g/ }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('radio', { name: /^Kimi K3\.1 Pro\s*pojia/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: /^Kimi K3\s*pojia\/kimi-k3/ }));
  expect(onChangeModel).toHaveBeenCalledExactlyOnceWith({ model: 'pojia/kimi-k3', reasoning_effort: null }, provider);
});

it('searches across providers via shared picker without auto-focus, supports keyboard/IME, and returns to Step 1 with effort ready', () => {
  const groups: ModelGroup[] = [
    { provider: 'codex', availability: null, selectionProblem: null, catalog: makeCatalog('codex', 13) },
    {
      provider: 'claude', availability: null, selectionProblem: null,
      catalog: makeCatalog('claude', 12, [{
        id: 'deepseek-r1', model: 'deepseek-r1', resolved_model: null, display_name: 'DeepSeek R1',
        description: '', is_default: false, default_reasoning_effort: 'medium',
        supported_reasoning_efforts: [{ reasoning_effort: 'low', description: null }, { reasoning_effort: 'high', description: null }],
      }]),
    },
  ];
  const onChangeModel = vi.fn();
  render(<MobileSessionSettingsControl groups={groups} provider="codex" selection={{ model: 'codex-model-1', reasoning_effort: 'high' }} onChangeModel={onChangeModel} />);

  fireEvent.click(screen.getByRole('button', { name: /^Session model and mode:/ }));
  const dialog = screen.getByRole('dialog', { name: 'Session model and mode' });
  expect(within(dialog).getByRole('radiogroup', { name: 'Reasoning effort' })).toBeTruthy();

  fireEvent.click(within(dialog).getByRole('button', { name: /^Change model: CODEX Model 1, Codex/ }));
  const search = within(dialog).getByRole('searchbox', { name: 'Search models' });
  expect(document.activeElement).not.toBe(search);
  expect(within(within(dialog).getByRole('group', { name: 'Providers' })).getByRole('radio', { name: 'Codex' }).getAttribute('aria-checked')).toBe('true');

  // Empty search recovery and IME Enter guard.
  fireEvent.change(search, { target: { value: 'zzzzz' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Show all models' }));
  expect((search as HTMLInputElement).value).toBe('');

  fireEvent.change(search, { target: { value: 'deepseek' } });
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true });
  expect(onChangeModel).not.toHaveBeenCalled();

  // Keyboard ArrowDown -> ArrowUp returns to search; Enter picks DeepSeek R1 and returns to Step 1.
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect((document.activeElement as HTMLElement).getAttribute('role')).toBe('radio');
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: 'Enter' });

  expect(onChangeModel).toHaveBeenLastCalledWith({ model: 'deepseek-r1', reasoning_effort: null }, 'claude');
  expect(within(dialog).getByRole('button', { name: /^Change model: DeepSeek R1, Claude/ })).toBeTruthy();

  // Switch back to codex/codex-model-1 while async props remain stale, then re-pick it without clobbering pending effort.
  fireEvent.click(within(dialog).getByRole('button', { name: /^Change model:/ }));
  fireEvent.change(within(dialog).getByRole('searchbox', { name: 'Search models' }), { target: { value: 'codex-model-1' } });
  fireEvent.click(within(within(dialog).getByRole('group', { name: 'Models' })).getByRole('radio', { name: /^CODEX Model 1(Selected)?$/ }));
  expect(onChangeModel).toHaveBeenLastCalledWith({ model: 'codex-model-1', reasoning_effort: null }, 'codex');

  onChangeModel.mockClear();
  fireEvent.click(within(dialog).getByRole('button', { name: /^Change model:/ }));
  fireEvent.click(within(within(dialog).getByRole('group', { name: 'Models' })).getByRole('radio', { name: /^CODEX Model 1(Selected)?$/ }));
  expect(onChangeModel).not.toHaveBeenCalled();
  expect(within(dialog).getByRole('radio', { name: 'Default' }).getAttribute('aria-checked')).toBe('true');
});
