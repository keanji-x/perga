import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modalIsOpen, openModalDialogs } from '../layer/public.tsx';
import { detectShortcutPlatform, ShortcutRecorder } from './public.ts';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function appendVisibleAriaModal(doc: Document = document) {
  const dialog = doc.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  vi.spyOn(dialog, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  doc.body.append(dialog);
  return dialog;
}

describe('detectShortcutPlatform', () => {
  it.each([
    { source: 'Apple client hints', navigator: { userAgentData: { platform: 'macOS' }, platform: 'Win32' }, expected: 'apple' },
    { source: 'Windows client hints', navigator: { userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }, expected: 'other' },
    { source: 'the legacy platform', navigator: { platform: 'Linux x86_64', userAgent: 'Macintosh' }, expected: 'other' },
    { source: 'an Apple mobile platform', navigator: { platform: 'iPhone' }, expected: 'apple' },
    { source: 'the user agent fallback', navigator: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0)' }, expected: 'apple' },
    { source: 'an absent navigator', navigator: undefined, expected: 'other' },
  ])('detects platform using $source', ({ navigator, expected }) => {
    vi.stubGlobal('navigator', navigator);
    expect(detectShortcutPlatform()).toBe(expected);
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

describe('ShortcutRecorder', () => {
  it('cancels on blur and Escape (suppressing repeats) while passing through bare Tab', () => {
    const onCancel = vi.fn();
    const onCapture = vi.fn(() => true);
    render(createElement(ShortcutRecorder, {
      ariaLabel: 'Search shortcut', displayValue: 'Ctrl+K', recording: true,
      onStartRecording: vi.fn(), onCancelRecording: onCancel, onCaptureEvent: onCapture,
    }));
    const button = screen.getByRole('button', { name: 'Search shortcut' });
    fireEvent.keyDown(button, { key: 'Tab' });
    expect(onCapture).not.toHaveBeenCalled();

    const escRepeat = new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true, cancelable: true });
    button.dispatchEvent(escRepeat);
    expect(escRepeat.defaultPrevented).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();

    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    button.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.blur(button);
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
