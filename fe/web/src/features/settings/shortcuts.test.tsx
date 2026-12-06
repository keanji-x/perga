// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyShortcutBinding,
  findShortcutConflicts,
  findShortcutResetConflicts,
  hasShortcutCustomizations,
  resetAllShortcuts,
  resetShortcut,
  resolveShortcutEntries,
  unbindShortcut,
  type KeyChord,
  type ShortcutCommandDescriptor,
  type ShortcutOverrides,
} from '../../../../core/domain/shortcuts.ts';
import { useState } from '../../ui/state/public.ts';
import { ShortcutsPane } from './shortcuts.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ctrlK: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: 'K' };
const metaK: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: 'K' };
const ctrlP: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: 'P' };
const metaP: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: 'P' };

const catalog: readonly ShortcutCommandDescriptor[] = [
  {
    id: 'search.open',
    label: 'Search conversations',
    description: 'Search conversations across your workspace.',
    category: 'Navigation',
    scope: 'global',
    defaultBindings: [ctrlK, metaK],
  },
  {
    id: 'files.quickOpen',
    label: 'Open a file',
    description: 'Search and open files in the current track workspace.',
    category: 'Navigation',
    scope: 'track',
    defaultBindings: [ctrlP, metaP],
  },
  {
    id: 'report.recent',
    label: 'Open recent report',
    description: 'Jump to the latest report.',
    category: 'Reports',
    scope: 'track',
    defaultBindings: [],
  },
];

function Harness({
  initialOverrides = {},
  platform = 'other',
  onBeginRecording = () => () => undefined,
}: Readonly<{
  initialOverrides?: ShortcutOverrides;
  platform?: 'apple' | 'other';
  onBeginRecording?: () => () => void;
}>) {
  const [overrides, setOverrides] = useState<ShortcutOverrides>(initialOverrides);
  const entries = resolveShortcutEntries(catalog, overrides);
  return (
    <ShortcutsPane
      entries={entries}
      hasCustomizations={hasShortcutCustomizations(catalog, overrides)}
      platform={platform}
      actions={{
        findConflicts: (id, chord) => findShortcutConflicts(catalog, overrides, id, chord),
        findResetConflicts: (id) => findShortcutResetConflicts(catalog, overrides, id),
        bind: (id, chord, options) => setOverrides((prev) => applyShortcutBinding(catalog, prev, id, chord, options)),
        unbind: (id) => setOverrides((prev) => unbindShortcut(catalog, prev, id)),
        reset: (id, options) => setOverrides((prev) => resetShortcut(prev, id, { catalog, replaceConflicts: options?.replaceConflicts })),
        resetAll: () => setOverrides((prev) => resetAllShortcuts(prev, catalog)),
      }}
      onBeginRecording={onBeginRecording}
    />
  );
}

describe('ShortcutsPane', () => {
  it('groups commands by category and shows default, apple, and unbound rows automatically', () => {
    render(<Harness platform="apple" />);
    const nav = within(screen.getByRole('region', { name: 'Navigation' }));
    expect(nav.getByRole('button', { name: 'Search conversations shortcut' }).textContent).toBe('⌘K');
    expect(nav.getByRole('button', { name: 'Open a file shortcut' }).textContent).toBe('⌘P');

    const reports = within(screen.getByRole('region', { name: 'Reports' }));
    expect(reports.getByRole('button', { name: 'Open recent report shortcut' }).textContent).toBe('Not set');
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
  });

  it('validates invalid keys, records valid chords, supports Clear/Reset/Reset all, and restores focus', async () => {
    const releaseRecording = vi.fn();
    const onBeginRecording = vi.fn(() => releaseRecording);
    render(<Harness onBeginRecording={onBeginRecording} />);

    const searchRecorder = screen.getByRole('button', { name: 'Search conversations shortcut' });
    await userEvent.click(searchRecorder);
    expect(searchRecorder.textContent).toBe('Press shortcut…');
    expect(onBeginRecording).toHaveBeenCalledTimes(1);
    expect(releaseRecording).not.toHaveBeenCalled();

    // Bare modifier keys are ignored without preventing default or exiting recording mode.
    const bareCtrl = new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(bareCtrl); });
    expect(bareCtrl.defaultPrevented).toBe(false);
    expect(searchRecorder.textContent).toBe('Press shortcut…');

    // Unmodified letter is rejected inline while remaining in recording mode.
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ' });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Include Ctrl, Alt, or Cmd/Meta');
    expect(searchRecorder.getAttribute('aria-describedby')).toBe(alert.id);
    expect(searchRecorder.textContent).toBe('Press shortcut…');

    // Valid chord commits, releases recording lock, and clears error.
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(searchRecorder.textContent).toBe('Ctrl+Shift+K');
    expect(releaseRecording).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeTruthy();

    // Re-recording the default Ctrl+K half restores default cleanly (no Reset button).
    await userEvent.click(searchRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(searchRecorder.textContent).toBe('Ctrl+K');
    expect(screen.queryByRole('button', { name: 'Reset Search conversations shortcut' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();

    // Clear unbinds, hides Clear button, and restores focus to the row's recorder.
    await userEvent.click(screen.getByRole('button', { name: 'Clear Search conversations shortcut' }));
    expect(searchRecorder.textContent).toBe('Not set');
    expect(screen.queryByRole('button', { name: 'Clear Search conversations shortcut' })).toBeNull();
    expect(document.activeElement).toBe(searchRecorder);

    // Reset restores default binding and restores focus to the row's recorder.
    await userEvent.click(screen.getByRole('button', { name: 'Reset Search conversations shortcut' }));
    expect(searchRecorder.textContent).toBe('Ctrl+K');
    expect(screen.queryByRole('button', { name: 'Reset all' })).toBeNull();
    expect(document.activeElement).toBe(searchRecorder);

    // Bind default-unbound command and then Reset all -> focuses first recorder.
    const recentRecorder = screen.getByRole('button', { name: 'Open recent report shortcut' });
    await userEvent.click(recentRecorder);
    fireEvent.keyDown(window, { key: 'F8', code: 'F8' });
    expect(recentRecorder.textContent).toBe('F8');
    await userEvent.click(screen.getByRole('button', { name: 'Reset all' }));
    expect(recentRecorder.textContent).toBe('Not set');
    expect(document.activeElement).toBe(searchRecorder);
  });

  it('shows inline conflict resolution for both recording and single-row Reset, and clears stale banners on other row edits', async () => {
    render(<Harness />);
    const searchRecorder = screen.getByRole('button', { name: 'Search conversations shortcut' });
    const fileRecorder = screen.getByRole('button', { name: 'Open a file shortcut' });

    await userEvent.click(fileRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(screen.getByText(/Ctrl\+K is already assigned to Search conversations\./)).toBeTruthy();

    // Mutating another row clears the stale conflict banner.
    await userEvent.click(screen.getByRole('button', { name: 'Clear Search conversations shortcut' }));
    expect(screen.queryByText(/already assigned to/)).toBeNull();

    // Reset search.open back to default, then record conflicting Ctrl+K on Open a file and Cancel -> focus returns to recorder.
    await userEvent.click(screen.getByRole('button', { name: 'Reset Search conversations shortcut' }));
    await userEvent.click(fileRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fileRecorder.textContent).toBe('Ctrl+P');
    expect(document.activeElement).toBe(fileRecorder);

    // Record conflicting Ctrl+K on Open a file and Replace -> steals Ctrl+K and unbinds Search conversations.
    await userEvent.click(fileRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(fileRecorder.textContent).toBe('Ctrl+K');
    expect(searchRecorder.textContent).toBe('Not set');
    expect(document.activeElement).toBe(fileRecorder);

    // Clicking Reset on Search conversations surfaces a reset-conflict prompt instead of creating duplicates!
    await userEvent.click(screen.getByRole('button', { name: 'Reset Search conversations shortcut' }));
    expect(screen.getByText(/Default shortcut \(Ctrl\+K\) is already assigned to Open a file\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(searchRecorder.textContent).toBe('Ctrl+K');
    expect(fileRecorder.textContent).toBe('Not set');
    expect(document.activeElement).toBe(searchRecorder);

    // Paired-half conflict: Open a file steals Meta+K, then user re-records Ctrl+K on Search conversations.
    // Banner must accurately name Open a file (Super+K) rather than claiming Ctrl+K is assigned to it.
    await userEvent.click(fileRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', metaKey: true });
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(fileRecorder.textContent).toBe('Super+K');
    expect(searchRecorder.textContent).toBe('Not set');

    await userEvent.click(searchRecorder);
    fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(screen.getByText(/Default shortcut \(Ctrl\+K\) conflicts with Open a file \(Super\+K\)\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Replace' }));
    expect(searchRecorder.textContent).toBe('Ctrl+K');
    expect(fileRecorder.textContent).toBe('Not set');
    expect(screen.queryByRole('button', { name: 'Reset Search conversations shortcut' })).toBeNull();
    expect(document.activeElement).toBe(searchRecorder);
  });

  it('cancels recording on Escape and releases recording state on unmount', async () => {
    const releaseRecording = vi.fn();
    const onBeginRecording = vi.fn(() => releaseRecording);
    const view = render(<Harness onBeginRecording={onBeginRecording} />);
    const recorder = screen.getByRole('button', { name: 'Search conversations shortcut' });

    await userEvent.click(recorder);
    expect(recorder.textContent).toBe('Press shortcut…');
    expect(onBeginRecording).toHaveBeenCalledTimes(1);

    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(recorder.textContent).toBe('Ctrl+K');
    expect(releaseRecording).toHaveBeenCalledTimes(1);

    // Unmounting while recording must release recording state.
    await userEvent.click(recorder);
    expect(onBeginRecording).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(releaseRecording).toHaveBeenCalledTimes(2);
  });
});
