// The Claude group's row layout in a real browser (#1822, owner layout 2026-09-28): one line per row,
// the name at the left and the resolved model small at the right, which truncates rather than overflow
// a phone.
import '../../../styles/entry.css';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page } from 'vitest/browser';

declare module 'vitest/browser' {
  interface BrowserCommands {
    wheelScroll(selector: string, deltaY: number, position?: { x: number; y: number }): Promise<void>;
  }
}

import { FOLLOW_INSTALLATION_DEFAULT, type ModelSelection } from '../../../../../core/domain/conversation.ts';
import { type ModelCatalog } from '../../../../../core/domain/conversation-models.ts';
import { useState } from '../../../ui/state/public.ts';
import { ModelPill } from './model-pill.tsx';

afterEach(async () => { cleanup(); await page.viewport(1280, 720); });

const LONG = 'claude-opus-5-5-with-an-unusually-long-resolved-identifier-20260928[1m]';
const levels = [
  { reasoning_effort: 'low', description: null },
  { reasoning_effort: 'high', description: null },
];

function entry(value: string, resolved: string | null, name: string): ModelCatalog['models'][number] {
  return { id: value, model: value, resolved_model: resolved, display_name: name, description: '', is_default: false,
    supported_reasoning_efforts: levels, default_reasoning_effort: null };
}

const CATALOG: ModelCatalog = {
  models: [entry('opus[1m]', LONG, 'Opus (1M context)'), entry('haiku', 'claude-haiku-4-5-20251001', 'Haiku')],
  default: { model: LONG, reasoning_effort: null, supported_reasoning_efforts: levels },
  default_source: 'claude_cli', source: 'live', fetched_at_ms: 1,
};

function StatefulModelPill({ onChange }: Readonly<{ onChange: (next: ModelSelection, provider: 'claude') => void }>) {
  const [selection, setSelection] = useState<ModelSelection>(FOLLOW_INSTALLATION_DEFAULT);
  return (
    <ModelPill
      provider="claude"
      selection={selection}
      onChange={(next, provider) => {
        setSelection(next);
        onChange(next, provider);
      }}
      groups={[{ provider: 'claude', availability: null, catalog: CATALOG }]}
    />
  );
}

it.each([390, 1280])('each Claude row is one line, its resolved id at the right and cut before the menu overflows (%ipx)', async (width) => {
  await page.viewport(width, 844);
  render(<ModelPill provider="claude" selection={FOLLOW_INSTALLATION_DEFAULT} onChange={vi.fn()}
    groups={[{ provider: 'claude', availability: null, catalog: CATALOG }]} />);
  await userEvent.click(screen.getByRole('button', { name: /^Model:/ }));
  const menu = await screen.findByRole('dialog');
  await userEvent.click(within(menu).getByRole('button', { name: /^Change model:/ }));
  const bounds = menu.getBoundingClientRect();
  expect(bounds.left).toBeGreaterThanOrEqual(0);
  expect(bounds.right).toBeLessThanOrEqual(width);
  const rights: number[] = [];
  for (const [name, resolved] of [['Default', LONG], ['Opus (1M context)', LONG], ['Haiku', 'claude-haiku-4-5-20251001']] as const) {
    const row = within(menu).getByRole('radio', { name: new RegExp(`^${name.replace(/[()]/g, '\\$&')}`) });
    const label = within(row).getByText(name, { exact: true });
    const id = within(row).getByTitle(resolved);
    const [labelBox, idBox, rowBox] = [label.getBoundingClientRect(), id.getBoundingClientRect(), row.getBoundingClientRect()];
    /* One line: the id sits beside the name, not beneath it, and ends at the row's right. */
    expect(Math.abs(idBox.top - labelBox.top)).toBeLessThan(4);
    expect(idBox.left).toBeGreaterThanOrEqual(labelBox.right);
    expect(idBox.right).toBeLessThanOrEqual(rowBox.right);
    /* The selected row's check mark takes its own room at the far right. */
    if (!(row.textContent ?? '').includes('Selected')) rights.push(idBox.right);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
  }
  /* Right-aligned: every id ends at the same edge, whatever the name before it. */
  expect(rights).toHaveLength(2);
  expect(Math.max(...rights) - Math.min(...rights)).toBeLessThan(1);
  /* The long id gives way with an ellipsis: its box is narrower than its text. */
  const long = within(menu).getAllByTitle(LONG)[0];
  expect(long.scrollWidth).toBeGreaterThan(long.clientWidth);
  expect(getComputedStyle(long).textOverflow).toBe('ellipsis');
  expect(document.documentElement.scrollWidth).toBe(width);
});

it('adjusts reasoning effort immediately from the Level 1 slider without adding a synthetic Default tick', async () => {
  const onChange = vi.fn();
  render(<StatefulModelPill onChange={onChange} />);
  await page.getByRole('button', { name: /^Model:/ }).click();
  const slider = screen.getByRole('slider', { name: 'Reasoning effort' });
  expect(slider.getAttribute('aria-valuemax')).toBe('1');
  expect(slider.getAttribute('aria-valuetext')).toBe('Default');
  const track = slider.getBoundingClientRect();
  await userEvent.pointer({
    keys: '[MouseLeft]',
    target: slider,
    coords: { clientX: track.right - 3, clientY: track.top + track.height / 2 },
  });
  expect(onChange).toHaveBeenLastCalledWith({ model: null, reasoning_effort: 'high' }, 'claude');
  await userEvent.pointer({
    keys: '[MouseLeft]',
    target: slider,
    coords: { clientX: track.left + 3, clientY: track.top + track.height / 2 },
  });
  expect(onChange).toHaveBeenLastCalledWith({ model: null, reasoning_effort: 'low' }, 'claude');
});

it('shows the OpenCode model source in the list, search results, and selected model', async () => {
  const onChange = vi.fn();
  const provider = 'acp:opencode';
  const groups = [{ provider, availability: null, catalog: {
    ...CATALOG,
    models: [
      entry('0g/kimi-k3', null, 'Kimi K3'),
      entry('pojia/kimi-k3', null, 'Kimi K3'),
      entry('tokenhub/opencode-go/kimi-k3', null, 'Kimi K3'),
      entry('pojia/kimi-k3.1-pro', null, 'Kimi K3.1 Pro'),
      ...['beam-free', 'big-pickle', 'flint-40b-free'].map((model) => entry(`opencode/${model}`, null, model)),
    ],
    default: { model: '0g/kimi-k3', reasoning_effort: null, supported_reasoning_efforts: levels },
    default_source: 'config_read' as const,
  } }];
  const { rerender } = render(<ModelPill provider={provider} groups={groups} onChange={onChange}
    selection={{ model: '0g/kimi-k3', reasoning_effort: null }} />);
  await userEvent.click(screen.getByRole('button', { name: /^Model:.*Kimi K3 · 0g/ }));
  const menu = within(await screen.findByRole('dialog'));
  await userEvent.click(menu.getByRole('button', { name: /^Change model:/ }));
  expect(menu.getByRole('radio', { name: 'Default Kimi K3 · 0g' })).toBeTruthy();
  expect(menu.getByRole('radio', { name: /^Kimi K3 0g/ }).getAttribute('aria-checked')).toBe('true');
  expect(menu.getByRole('radio', { name: 'Kimi K3 tokenhub/opencode-go/kimi-k3' })).toBeTruthy();
  expect(menu.getByRole('radio', { name: 'Kimi K3.1 Pro pojia' })).toBeTruthy();

  const search = menu.getByRole('searchbox');
  await userEvent.type(search, 'k3');
  expect(menu.getAllByRole('radio', { name: /^Kimi K3 / })).toHaveLength(3);
  await userEvent.type(search, ' pojia');
  expect(menu.getAllByRole('radio')).toHaveLength(2);
  await userEvent.click(menu.getByRole('radio', { name: 'Kimi K3 pojia/kimi-k3' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ model: 'pojia/kimi-k3', reasoning_effort: null }, provider);
  rerender(<ModelPill provider={provider} groups={groups} onChange={onChange}
    selection={{ model: 'pojia/kimi-k3', reasoning_effort: null }} />);
  expect(screen.getByRole('button', { name: /^Model:.*Kimi K3 · pojia/ })).toBeTruthy();
});

it('scrolls long model and provider lists inside the desktop split picker without overflowing the footer', async () => {
  await page.viewport(1280, 720);
  const catalog = (count: number, prefix: string): ModelCatalog => ({
    models: Array.from({ length: count }, (_, index) => entry(`${prefix}-${index + 1}`, null, `${prefix} Model ${index + 1}`)),
    default: { model: `${prefix}-1`, reasoning_effort: null, supported_reasoning_efforts: levels },
    default_source: 'config_read',
    source: 'live',
    fetched_at_ms: 1,
  });
  const groups = [
    { provider: 'acp:opencode', availability: null, catalog: catalog(25, 'OpenCode') },
    ...Array.from({ length: 11 }, (_, index) => ({
      provider: `provider-${index + 1}`,
      availability: null,
      catalog: catalog(2, `P${index + 1}`),
    })),
  ];

  render(
    <div style={{ position: 'fixed', bottom: 40, left: 40 }}>
      <ModelPill
        provider="acp:opencode"
        selection={FOLLOW_INSTALLATION_DEFAULT}
        onChange={vi.fn()}
        groups={groups}
        appliesNextTurn
      />
    </div>,
  );

  await userEvent.click(screen.getByRole('button', { name: /^Model:/ }));
  const dialog = await screen.findByRole('dialog');
  await userEvent.click(within(dialog).getByRole('button', { name: /^Change model:/ }));

  const modelPane = within(dialog).getByRole('group', { name: 'Models' });
  const providerRail = within(dialog).getByRole('group', { name: 'Providers' });
  const note = within(dialog).getByRole('note');

  expect(modelPane.scrollHeight).toBeGreaterThan(modelPane.clientHeight);
  expect(providerRail.scrollHeight).toBeGreaterThan(providerRail.clientHeight);
  expect(modelPane.getBoundingClientRect().bottom).toBeLessThanOrEqual(note.getBoundingClientRect().top + 1);
  expect(dialog.scrollHeight).toBeLessThanOrEqual(dialog.clientHeight + 1);

  await commands.wheelScroll('[role="radio"]:has-text("OpenCode Model 5")', 300);
  await expect.poll(() => modelPane.scrollTop).toBeGreaterThan(0);
  expect(dialog.scrollTop).toBe(0);

  await commands.wheelScroll('[role="radio"]:has-text("provider-3")', 200);
  await expect.poll(() => providerRail.scrollTop).toBeGreaterThan(0);
  expect(dialog.scrollTop).toBe(0);
});
