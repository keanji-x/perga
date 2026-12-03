import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modalIsOpen, openModalDialogs } from '../layer/public.tsx';
import { platformShortcutLabel, PRESERVE_CTRL_SHORTCUTS_ATTR, useCommandShortcut } from './public.ts';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pressShortcut(options: KeyboardEventInit = {}, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}

function appendVisibleAriaModal(doc: Document = document) {
  const dialog = doc.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  vi.spyOn(dialog, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  doc.body.append(dialog);
  return dialog;
}

describe('platformShortcutLabel', () => {
  it.each([
    { source: 'Apple client hints', navigator: { userAgentData: { platform: 'macOS' }, platform: 'Win32' }, expected: '⌘K' },
    { source: 'Windows client hints', navigator: { userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }, expected: 'Ctrl+K' },
    { source: 'the legacy platform', navigator: { platform: 'Linux x86_64', userAgent: 'Macintosh' }, expected: 'Ctrl+K' },
    { source: 'an Apple mobile platform', navigator: { platform: 'iPhone' }, expected: '⌘K' },
    { source: 'the user agent fallback', navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0)' }, expected: '⌘K' },
    { source: 'an absent navigator', navigator: undefined, expected: 'Ctrl+K' },
  ])('formats the supplied key using $source', ({ navigator, expected }) => {
    vi.stubGlobal('navigator', navigator);
    expect(platformShortcutLabel('K')).toBe(expected);
  });
});

describe('useCommandShortcut', () => {
  it.each([
    { chord: 'Ctrl+K', options: {} },
    { chord: 'Meta+K with an uppercase event key', options: { key: 'K', ctrlKey: false, metaKey: true } },
    { chord: 'Ctrl+Meta+K', options: { metaKey: true } },
    { chord: 'a repeated Ctrl+K', options: { repeat: true } },
  ])('invokes and prevents the default for $chord', ({ options }) => {
    const open = vi.fn();
    renderHook(() => useCommandShortcut('k', open));
    expect(pressShortcut(options).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([
    { chord: 'an unmodified key', options: { ctrlKey: false } },
    { chord: 'a different key', options: { key: 'p' } },
    { chord: 'an Alt chord', options: { altKey: true } },
    { chord: 'a Shift chord', options: { shiftKey: true } },
    { chord: 'an IME composing event', options: { isComposing: true } },
    { chord: 'an IME key code', options: { keyCode: 229 } },
  ])('passes through $chord', ({ options }) => {
    const open = vi.fn();
    renderHook(() => useCommandShortcut('k', open));
    expect(pressShortcut(options).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('accepts Shift when the resulting key still matches and allowShift is enabled', () => {
    const open = vi.fn();
    renderHook(() => useCommandShortcut('/', open, { allowShift: true }));

    expect(pressShortcut({ key: '?', shiftKey: true }).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(pressShortcut({ key: '/', shiftKey: true }).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it('passes the original event and lets the callback inspect repeat', () => {
    const onRepeat = vi.fn();
    renderHook(() => useCommandShortcut('k', event => {
      if (event.repeat) onRepeat(event);
    }));

    pressShortcut();
    expect(onRepeat).not.toHaveBeenCalled();
    const repeated = pressShortcut({ repeat: true });
    expect(onRepeat).toHaveBeenCalledOnce();
    expect(onRepeat.mock.calls[0]?.[0]).toBe(repeated);
  });

  it('handles the key in capture even when the target stops propagation', () => {
    const open = vi.fn();
    const target = document.createElement('input');
    document.body.append(target);
    target.addEventListener('keydown', event => event.stopPropagation());
    renderHook(() => useCommandShortcut('k', open));

    expect(pressShortcut({}, target).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('passes through while disabled or unmounted', () => {
    const open = vi.fn();
    const view = renderHook(({ callback }: { callback?: () => void }) => useCommandShortcut('k', callback), { initialProps: {} });
    expect(pressShortcut().defaultPrevented).toBe(false);

    view.rerender({ callback: open });
    expect(pressShortcut().defaultPrevented).toBe(true);
    view.unmount();

    expect(pressShortcut().defaultPrevented).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('respects a focused ancestor that reserves Ctrl-only shortcuts and still invokes for Meta', () => {
    const open = vi.fn();
    const host = document.createElement('div');
    host.setAttribute(PRESERVE_CTRL_SHORTCUTS_ATTR, '');
    const input = document.createElement('textarea');
    host.append(input);
    document.body.append(host);
    input.focus();
    expect(document.activeElement).toBe(input);
    renderHook(() => useCommandShortcut('k', open));

    expect(pressShortcut({}, input).defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(pressShortcut({ ctrlKey: false, metaKey: true }, input).defaultPrevented).toBe(true);
    expect(pressShortcut({ metaKey: true }, input).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('prevents the browser default when a modal blocks invocation', () => {
    const open = vi.fn();
    const dialog = appendVisibleAriaModal();
    renderHook(() => useCommandShortcut('k', open));

    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();

    dialog.hidden = true;
    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('leaves the browser default when a modal blocks invocation and overrideBrowserShortcut is false', () => {
    const open = vi.fn();
    const dialog = appendVisibleAriaModal();
    renderHook(() => useCommandShortcut('k', open, { overrideBrowserShortcut: false }));

    expect(pressShortcut().defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();

    dialog.hidden = true;
    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it('allows one modal with the option and blocks invocation with two', () => {
    const open = vi.fn();
    appendVisibleAriaModal();
    renderHook(() => useCommandShortcut('k', open, { allowOverSingleModal: true }));

    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);

    appendVisibleAriaModal();
    expect(pressShortcut().defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('modal dialog detection', () => {
  it('returns rendered modal dialogs in document order and excludes hidden or non-modal elements', () => {
    const first = appendVisibleAriaModal();
    const unrendered = document.createElement('div');
    unrendered.setAttribute('role', 'dialog');
    unrendered.setAttribute('aria-modal', 'true');
    document.body.append(unrendered);
    const nonModal = appendVisibleAriaModal();
    nonModal.setAttribute('aria-modal', 'false');
    appendVisibleAriaModal().setAttribute('role', 'alertdialog');
    appendVisibleAriaModal().hidden = true;
    const hiddenParent = document.createElement('section');
    hiddenParent.hidden = true;
    hiddenParent.append(appendVisibleAriaModal());
    document.body.append(hiddenParent);
    const second = appendVisibleAriaModal();

    expect(openModalDialogs()).toEqual([first, second]);
    expect(modalIsOpen()).toBe(true);

    first.remove();
    second.remove();
    expect(openModalDialogs()).toEqual([]);
    expect(modalIsOpen()).toBe(false);
  });

  it('checks the supplied document independently of the window document', () => {
    const other = document.implementation.createHTMLDocument();
    const dialog = appendVisibleAriaModal(other);

    expect(openModalDialogs(other)).toEqual([dialog]);
    expect(modalIsOpen(other)).toBe(true);
    expect(openModalDialogs()).toEqual([]);
    expect(modalIsOpen()).toBe(false);
  });
});
