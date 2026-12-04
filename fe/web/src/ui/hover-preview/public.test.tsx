import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HoverPreview } from './public.tsx';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
function mount() {
  return render(<HoverPreview title="Notes" trigger={activate => <button onClick={activate}>Notes</button>}><button>Action</button></HoverPreview>);
}
function advance(ms: number) { act(() => { vi.advanceTimersByTime(ms); }); }

it('only observes and reads host styles while a preview is engaged', () => {
  const observe = vi.spyOn(MutationObserver.prototype, 'observe');
  const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
  const style = vi.spyOn(window, 'getComputedStyle');
  try {
    const { container } = mount();
    const trigger = container.querySelector('button')!;
    expect(observe).not.toHaveBeenCalled();
    expect(style).not.toHaveBeenCalled();

    fireEvent.pointerEnter(trigger);
    expect(observe).toHaveBeenCalled();
    expect(style).toHaveBeenCalled();
    disconnect.mockClear();
    fireEvent.pointerLeave(trigger);
    advance(180);
    expect(disconnect).toHaveBeenCalled();

    observe.mockClear();
    style.mockClear();
    advance(300);
    expect(observe).not.toHaveBeenCalled();
    expect(style).not.toHaveBeenCalled();
  } finally {
    observe.mockRestore();
    disconnect.mockRestore();
    style.mockRestore();
  }
});

it('keeps unavailable jsdom geometry in preparation without public identity or synthetic activation', () => {
  mount(); fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
  const card = screen.getByRole('dialog', { hidden: true });
  expect(card.getAttribute('aria-hidden')).toBe('true');
  expect(card.hasAttribute('data-nc-link-preview')).toBe(false);
  expect(card.hasAttribute('data-nc-escape-layer')).toBe(false);
  const action = vi.fn(); card.querySelector('button')!.addEventListener('click', action);
  fireEvent.click(card.querySelector('button')!); expect(action).not.toHaveBeenCalled();
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  fireEvent(document, escape); expect(escape.defaultPrevented).toBe(false);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Notes' }), { key: 'Escape' });
  expect(card.isConnected).toBe(false);
});
it('cancels an accidental hover before opening', () => {
  mount(); fireEvent.pointerEnter(screen.getByRole('button', { name: 'Notes' }).parentElement!); advance(100);
  fireEvent.pointerLeave(screen.getByRole('button', { name: 'Notes' }).parentElement!); advance(2000);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
});
it('disposes unavailable preparation on outside press and unmount without waiting for completion', () => {
  const view = mount(); fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
  expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy();
  fireEvent.pointerDown(document.body); expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Notes' })); view.unmount(); advance(3000);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull(); expect(vi.getTimerCount()).toBe(0);
});

it('cancels a preparing hover request when its actual trigger is left', () => {
  mount(); const trigger = screen.getByRole('button', { name: 'Notes' }).parentElement!;
  fireEvent.pointerEnter(trigger); advance(300);
  expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy();
  fireEvent.pointerLeave(trigger); advance(180);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
});

it('cancels pre-commit hover on Escape and pre-commit ArrowDown on blur', () => {
  render(<>
    <HoverPreview title="Notes" trigger={activate => <button onClick={activate}>Notes</button>}><button>Action</button></HoverPreview>
    <button>Other</button>
  </>);
  const trigger = screen.getByRole('button', { name: 'Notes' });
  const other = screen.getByRole('button', { name: 'Other' });

  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    trigger.dispatchEvent(escape);
  });
  expect(escape.defaultPrevented).toBe(true);
  advance(500);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();

  act(() => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    other.focus();
  });
  advance(500);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  expect(document.activeElement).toBe(other);
});

it('cancels openTimer synchronously on leave so a late hover timer cannot strand the preview open', () => {
  const timer = vi.spyOn(window, 'setTimeout');
  try {
    mount();
    const trigger = screen.getByRole('button', { name: 'Notes' }).parentElement!;
    fireEvent.pointerEnter(trigger);
    const openCallback = timer.mock.calls.filter(([, delay]) => delay === 300).at(-1)![0] as () => void;
    act(() => {
      fireEvent.pointerLeave(trigger);
      openCallback();
    });
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
    advance(500);
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  } finally {
    timer.mockRestore();
  }
});

it('consumes only the first Escape when two Escape keys arrive before commit on a mounted waiting preview', () => {
  mount();
  const trigger = screen.getByRole('button', { name: 'Notes' });
  fireEvent.pointerEnter(trigger.parentElement!);
  const first = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  const second = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => {
    trigger.dispatchEvent(first);
    trigger.dispatchEvent(second);
  });
  expect(first.defaultPrevented).toBe(true);
  expect(second.defaultPrevented).toBe(false);
  advance(500);
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
});
