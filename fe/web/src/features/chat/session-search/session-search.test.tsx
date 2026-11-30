import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionSearchItemDto } from '../../../../../core/api/generated/wire.ts';
import { useState } from '../../../ui/state/public.ts';
import { SessionSearchPalette, type SessionSearchScope } from './public.tsx';

afterEach(cleanup);

function item(overrides: Partial<SessionSearchItemDto> = {}): SessionSearchItemDto {
  return {
    sessionId: 's1', trackId: 't', title: 'Review', trackTitle: 'Release', areaId: 'a', areaName: 'Work',
    trackKind: 'track', dailyDate: null, memoryAreaId: null, isLead: false, provider: 'codex', status: 'idle',
    archivedAtMs: null, trackClosedAtMs: null, updatedAtMs: 10_000, ...overrides,
  };
}

function setup(overrides: Partial<Parameters<typeof SessionSearchPalette>[0]> = {}) {
  const choose = vi.fn();
  const retry = vi.fn();
  function Palette() {
    const [scope, setScope] = useState<SessionSearchScope>('all');
    const [input, setInput] = useState('');
    return <SessionSearchPalette input={input} onInputChange={setInput} onScopeChange={setScope}
      scopes={['all', 'area', 'track']} scope={scope} items={[]} loading={false} error={null} loadingMore={false}
      nowMs={10_500} onRetry={retry} onChoose={choose} onClose={() => undefined} {...overrides} />;
  }
  render(<Palette />);
  return { choose, retry, input: screen.getByRole('combobox', { name: 'Search conversations' }) };
}

it('changes scope and distinguishes recent and filtered empty states', () => {
  const { input } = setup();
  fireEvent.click(screen.getByRole('radio', { name: 'Current Area' }));
  expect(screen.getByRole('radio', { name: 'Current Area' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('radio', { name: 'Current Track' }));
  expect(screen.getByRole('radio', { name: 'Current Track' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('radio', { name: 'All' }));
  expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByText('No recent conversations')).toBeTruthy();
  fireEvent.change(input, { target: { value: 'draft' } });
  expect(screen.getByText('No matching conversations')).toBeTruthy();
});

it('steps scope with bounded Tab, wraps with Alt+Arrow, and lets Tab reach Retry and Load more', () => {
  const onLoadMore = vi.fn();
  const { input } = setup({ items: [item(), item({ sessionId: 's2', title: 'Second' })], onLoadMore });
  const [first, second] = screen.getAllByRole('option');
  input.focus();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(input.getAttribute('aria-activedescendant')).toBe(second.id);
  for (const key of [{ key: 'Tab', isComposing: true }, { key: 'Tab', ctrlKey: true },
    { key: 'ArrowRight', altKey: true, metaKey: true }]) {
    expect(fireEvent.keyDown(input, key)).toBe(true);
    expect(screen.getByRole('radio', { name: 'All' }).getAttribute('aria-checked')).toBe('true');
  }
  // Shift+Tab on the first scope leaves the input so Dialog's Tab trap reaches the trailing Load more button.
  expect(fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Load more' }));
  input.focus();
  for (const [key, label] of [
    [{ key: 'Tab' }, 'Current Area'],
    [{ key: 'Tab' }, 'Current Track'],
  ] as const) {
    expect(fireEvent.keyDown(input, key)).toBe(false);
    expect(screen.getByRole('radio', { name: label }).getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  }
  // Tab on the last scope is not prevented so keyboard users can reach Close, Scope, and Load more.
  expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(true);
  // Alt+Arrow wraps cleanly in both directions without leaving the input.
  for (const [key, label] of [
    [{ key: 'ArrowRight', altKey: true }, 'All'],
    [{ key: 'ArrowLeft', altKey: true }, 'Current Track'],
    [{ key: 'ArrowLeft', altKey: true }, 'Current Area'],
    [{ key: 'ArrowLeft', altKey: true }, 'All'],
  ] as const) {
    expect(fireEvent.keyDown(input, key)).toBe(false);
    expect(screen.getByRole('radio', { name: label }).getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(input);
  }

  cleanup();
  const { input: errorInput, retry } = setup({ error: 'Search results expired. Retry to reload.' });
  errorInput.focus();
  // Shift+Tab from the initial scope wraps to the Retry button so expired-cursor recovery is keyboard accessible.
  expect(fireEvent.keyDown(errorInput, { key: 'Tab', shiftKey: true })).toBe(false);
  const retryButton = screen.getByRole('button', { name: 'Retry' });
  expect(document.activeElement).toBe(retryButton);
  fireEvent.click(retryButton);
  expect(retry).toHaveBeenCalledOnce();
});

it('offers retry when the request fails', () => {
  const { retry } = setup({ error: 'Could not search conversations.' });
  expect(screen.getByRole('alert').textContent).toContain('Could not search conversations.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('uses shared list selection, ignores composed Enter, and exposes pagination', () => {
  const onLoadMore = vi.fn();
  const second = item({ sessionId: 's2', title: null, isLead: true, archivedAtMs: 5, trackClosedAtMs: 9 });
  const { input, choose } = setup({ items: [item(), second], onLoadMore });
  const [first, lead] = screen.getAllByRole('option');
  expect(lead.textContent).toContain('Primary');
  expect(lead.textContent).toContain('Archived');
  expect(lead.textContent).toContain('Track closed');
  expect(lead.textContent).toContain('Work / Release');
  expect(lead.textContent).toContain('Just now');
  expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  fireEvent.keyDown(input, { key: 'PageDown' });
  expect(input.getAttribute('aria-activedescendant')).toBe(lead.id);
  fireEvent.keyDown(input, { key: 'p', ctrlKey: true });
  expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  fireEvent.keyDown(input, { key: 'n', ctrlKey: true });
  expect(input.getAttribute('aria-activedescendant')).toBe(lead.id);
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(choose).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(choose).toHaveBeenCalledExactlyOnceWith(second);
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(onLoadMore).toHaveBeenCalledOnce();
});

it('preserves keyboard selection when the pointer repeats its last position', () => {
  const { input } = setup({ items: [item(), item({ sessionId: 's2', title: 'Second' })] });
  const [first, second] = screen.getAllByRole('option');
  const move = (clientX: number, clientY: number) => {
    const event = createEvent.mouseMove(second, { clientX, clientY });
    Object.defineProperty(event, 'movementX', { value: 1 });
    fireEvent(second, event);
  };
  move(12, 24);
  expect(input.getAttribute('aria-activedescendant')).toBe(second.id);
  fireEvent.keyDown(input, { key: 'PageUp' });
  move(12, 24);
  expect(input.getAttribute('aria-activedescendant')).toBe(first.id);
  move(13, 25);
  expect(input.getAttribute('aria-activedescendant')).toBe(second.id);
});

it('shows the Primary badge on a primary conversation with a custom title', () => {
  setup({ items: [item({ title: 'Release decisions', isLead: true })] });
  expect(screen.getByRole('option', { name: /Release decisions.*Primary/ })).toBeTruthy();
});
