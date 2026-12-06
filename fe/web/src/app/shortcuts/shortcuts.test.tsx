// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ShortcutCommandDescriptor } from '../../../../core/domain/shortcuts.ts';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';
import { ShortcutsPane } from '../../features/settings/shortcuts.tsx';
import { Dialog } from '../../ui/dialog/public.tsx';
import { PRESERVE_CTRL_SHORTCUTS_ATTR } from '../../ui/shortcut/public.ts';
import { readReceiptsFixture } from '../providers/read-receipts-fixture.tsx';
import { Sidebar } from '../shell/desktop/sidebar.tsx';
import {
  createShortcutStore,
  SHORTCUT_COMMANDS,
  ShortcutProvider,
  useShortcutAction,
  useShortcutDisplay,
  useShortcutSettings,
  type ShortcutStorage,
} from './public.ts';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function createMemoryStorage(initial: Record<string, string> = {}): ShortcutStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

function appendVisibleAriaModal() {
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  vi.spyOn(dialog, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  document.body.append(dialog);
  return dialog;
}

function pressKey(init: KeyboardEventInit, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function ConnectedShortcutsPane() {
  const shortcuts = useShortcutSettings();
  return (
    <ShortcutsPane
      entries={shortcuts.entries}
      hasCustomizations={shortcuts.hasCustomizations}
      platform={shortcuts.platform}
      findConflicts={shortcuts.findConflicts}
      findResetConflicts={shortcuts.findResetConflicts}
      onBind={shortcuts.bind}
      onUnbind={shortcuts.unbind}
      onReset={shortcuts.reset}
      onResetAll={shortcuts.resetAll}
      onBeginRecording={shortcuts.beginRecording}
    />
  );
}

describe('shortcut auto-discovery, dispatcher, and persistence', () => {
  it('auto-discovers a newly declared default-unbound command in Settings before its feature mounts, then fires when mounted', async () => {
    const extendedCatalog: readonly ShortcutCommandDescriptor[] = [
      ...SHORTCUT_COMMANDS,
      {
        id: 'report.openRecent',
        label: 'Open recent report',
        description: 'Open the most recently edited report.',
        category: 'Reports',
        scope: 'track',
        defaultBindings: [],
      },
    ];
    const storage = createMemoryStorage();
    const store = createShortcutStore({ catalog: extendedCatalog, storage });
    const onRecentReport = vi.fn();

    function RecentReportFeature() {
      useShortcutAction('report.openRecent', onRecentReport);
      const display = useShortcutDisplay('report.openRecent');
      return <output data-testid="recent-label">{display.label ?? 'none'}</output>;
    }

    const view = render(
      <ShortcutProvider store={store} platform="other">
        <ConnectedShortcutsPane />
      </ShortcutProvider>,
    );

    const recorder = screen.getByRole('button', { name: 'Open recent report shortcut' });
    expect(recorder.textContent).toBe('Not set');

    await userEvent.click(recorder);
    fireEvent.keyDown(window, { key: 'r', code: 'KeyR', ctrlKey: true, altKey: true });
    expect(recorder.textContent).toBe('Ctrl+Alt+R');
    expect(storage.map.get(SHORTCUTS_KEY)).toContain('"report.openRecent":["Control+Alt+R"]');

    // Pressing before mount does not invoke handler or prevent browser default.
    expect(pressKey({ key: 'r', code: 'KeyR', ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(onRecentReport).not.toHaveBeenCalled();

    view.rerender(
      <ShortcutProvider store={store} platform="other">
        <ConnectedShortcutsPane />
        <RecentReportFeature />
      </ShortcutProvider>,
    );
    expect(screen.getByTestId('recent-label').textContent).toBe('Ctrl+Alt+R');
    const event = pressKey({ key: 'r', code: 'KeyR', ctrlKey: true, altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(onRecentReport).toHaveBeenCalledTimes(1);
  });

  it('dispatches through a single listener, prefers track scope over global, and leaves unbound/disabled/unmounted keys unprevented', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    store.bind('files.quickOpen', { ctrl: true, alt: false, shift: false, meta: false, key: 'K' });
    const onSearch = vi.fn();
    const onQuickOpen = vi.fn();

    function MountedCommands({ quickOpenEnabled }: Readonly<{ quickOpenEnabled: boolean }>) {
      useShortcutAction('search.open', onSearch);
      useShortcutAction('files.quickOpen', quickOpenEnabled ? onQuickOpen : undefined);
      return null;
    }

    const view = render(
      <ShortcutProvider store={store} platform="other">
        <MountedCommands quickOpenEnabled />
      </ShortcutProvider>,
    );

    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onQuickOpen).toHaveBeenCalledTimes(1);
    expect(onSearch).not.toHaveBeenCalled();

    // Disabling track-scoped handler falls through to active global handler.
    view.rerender(
      <ShortcutProvider store={store} platform="other">
        <MountedCommands quickOpenEnabled={false} />
      </ShortcutProvider>,
    );
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(1);

    // Unbinding search.open leaves Ctrl+K completely unprevented.
    act(() => store.unbind('search.open'));
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(onSearch).toHaveBeenCalledTimes(1);

    // Unmounting stops dispatching.
    act(() => store.resetAll());
    view.unmount();
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(false);
  });

  it('supports track.toggleReport default Ctrl+/, non-US Shift+/, overrideBrowserShortcut: false, and custom rebinding', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    const onToggleReport = vi.fn();

    function ReportToggleCommand() {
      useShortcutAction('track.toggleReport', onToggleReport, { overrideBrowserShortcut: false });
      return null;
    }

    render(
      <ShortcutProvider store={store} platform="other">
        <ReportToggleCommand />
      </ShortcutProvider>,
    );

    expect(pressKey({ key: '/', code: 'Slash', ctrlKey: true }).defaultPrevented).toBe(true);
    // Non-US keyboard layout where Shift+7 produces '/', while Shift+? passes through.
    expect(pressKey({ key: '?', code: 'Slash', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(pressKey({ key: '/', code: 'Digit7', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(onToggleReport).toHaveBeenCalledTimes(2);

    // With modal open and overrideBrowserShortcut: false, default is NOT prevented; hiding modal restores it.
    const modal = appendVisibleAriaModal();
    expect(pressKey({ key: '/', code: 'Slash', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(onToggleReport).toHaveBeenCalledTimes(2);
    modal.hidden = true;
    expect(pressKey({ key: '/', code: 'Slash', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onToggleReport).toHaveBeenCalledTimes(3);
    modal.remove();

    // Custom rebind to Alt+R replaces Ctrl+/ cleanly.
    act(() => store.bind('track.toggleReport', { ctrl: false, alt: true, shift: false, meta: false, key: 'R' }));
    expect(pressKey({ key: '/', code: 'Slash', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(pressKey({ key: 'r', code: 'KeyR', altKey: true }).defaultPrevented).toBe(true);
    expect(onToggleReport).toHaveBeenCalledTimes(4);
  });

  it('delivers original event with repeat, captures over stopPropagation, and passes through non-matching modifiers', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    const received: KeyboardEvent[] = [];

    function SearchCommand() {
      useShortcutAction('search.open', (event) => { received.push(event); });
      return null;
    }

    render(
      <ShortcutProvider store={store} platform="other">
        <SearchCommand />
      </ShortcutProvider>,
    );

    // Uppercase Meta+K and repeated Ctrl+K both invoke and pass the original event.
    expect(pressKey({ key: 'K', code: 'KeyK', metaKey: true }).defaultPrevented).toBe(true);
    const repeated = pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, repeat: true });
    expect(repeated.defaultPrevented).toBe(true);
    expect(received).toHaveLength(2);
    expect(received[0]?.repeat).toBe(false);
    expect(received[1]).toBe(repeated);
    expect(received[1]?.repeat).toBe(true);

    // Non-matching unmodified, different key, Alt, and Shift chords pass through untouched.
    for (const init of [
      { key: 'k', code: 'KeyK' },
      { key: 'x', code: 'KeyX', ctrlKey: true },
      { key: 'k', code: 'KeyK', ctrlKey: true, altKey: true },
      { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true },
    ]) {
      expect(pressKey(init).defaultPrevented).toBe(false);
    }
    expect(received).toHaveLength(2);

    // Capture phase runs even when the focused target stops propagation.
    const target = document.createElement('input');
    document.body.append(target);
    target.addEventListener('keydown', (event) => event.stopPropagation());
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }, target).defaultPrevented).toBe(true);
    expect(received).toHaveLength(3);
  });

  it('preserves Ctrl in terminal host, skips IME and AltGraph events, and enforces modal preventDefault / allowOverSingleModal', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    const onSearch = vi.fn();
    const onQuickOpen = vi.fn();

    function Commands({ allowOverSingleModal }: Readonly<{ allowOverSingleModal: boolean }>) {
      useShortcutAction('search.open', onSearch, { allowOverSingleModal });
      useShortcutAction('files.quickOpen', onQuickOpen);
      return null;
    }

    const view = render(
      <ShortcutProvider store={store} platform="other">
        <Commands allowOverSingleModal={false} />
      </ShortcutProvider>,
    );

    // Terminal preserve-ctrl-shortcuts: Ctrl+K passes through, Meta+K still invokes.
    const terminal = document.createElement('div');
    terminal.setAttribute(PRESERVE_CTRL_SHORTCUTS_ATTR, '');
    const textarea = document.createElement('textarea');
    terminal.append(textarea);
    document.body.append(terminal);
    textarea.focus();

    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }, textarea).defaultPrevented).toBe(false);
    expect(onSearch).not.toHaveBeenCalled();
    expect(pressKey({ key: 'k', code: 'KeyK', metaKey: true }, textarea).defaultPrevented).toBe(true);
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }, textarea).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(2);
    textarea.blur();
    terminal.remove();

    // IME composition, keyCode 229, and AltGraph are ignored.
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 229 }).defaultPrevented).toBe(false);
    act(() => store.bind('search.open', { ctrl: true, alt: true, shift: false, meta: false, key: 'Q' }));
    const altGrEvent = new KeyboardEvent('keydown', { key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    vi.spyOn(altGrEvent, 'getModifierState').mockImplementation((key) => key === 'AltGraph');
    act(() => { window.dispatchEvent(altGrEvent); });
    expect(altGrEvent.defaultPrevented).toBe(false);
    expect(onSearch).toHaveBeenCalledTimes(2);

    // Reset back to defaults and test dual-modifier Ctrl+Meta+K + modal gating.
    act(() => store.resetAll());
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(3);

    const modal1 = appendVisibleAriaModal();
    expect(pressKey({ key: 'p', code: 'KeyP', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onQuickOpen).not.toHaveBeenCalled();
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(3);

    // Hiding the modal restores invocation.
    modal1.hidden = true;
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(4);
    modal1.hidden = false;

    view.rerender(
      <ShortcutProvider store={store} platform="other">
        <Commands allowOverSingleModal />
      </ShortcutProvider>,
    );
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(5);

    const modal2 = appendVisibleAriaModal();
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(5);
    modal1.remove();
    modal2.remove();
  });

  it('keeps recording lock active across store updates, blocks Ctrl/Cmd+K while recording, and keeps Dialog open on Escape', async () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    const onSearch = vi.fn();
    const onCloseDialog = vi.fn();

    function SettingsWithSearch() {
      useShortcutAction('search.open', onSearch, { allowOverSingleModal: true });
      return (
        <Dialog purpose="form" origin={{ kind: 'surface-center' }} open title="Settings" onClose={onCloseDialog}>
          <ConnectedShortcutsPane />
        </Dialog>
      );
    }

    render(
      <ShortcutProvider store={store} platform="other">
        <SettingsWithSearch />
      </ShortcutProvider>,
    );

    const fileRecorder = screen.getByRole('button', { name: 'Open a file shortcut' });
    await userEvent.click(fileRecorder);

    // External store update while recording must NOT drop the recording lock!
    act(() => store.bind('track.toggleReport', { ctrl: false, alt: true, shift: false, meta: false, key: 'R' }));

    pressKey({ key: 'k', code: 'KeyK', ctrlKey: true });
    expect(onSearch).not.toHaveBeenCalled();
    expect(screen.getByText(/Ctrl\+K is already assigned to Search conversations\./)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(fileRecorder);
    expect(fileRecorder.textContent).toBe('Press shortcut…');

    pressKey({ key: 'Escape', code: 'Escape' }, fileRecorder);
    expect(fileRecorder.textContent).toBe('Ctrl+P');
    expect(onCloseDialog).not.toHaveBeenCalled();
  });

  it('syncs cross-tab storage updates even when only ShortcutProvider + useShortcutAction are mounted', () => {
    const storage = createMemoryStorage();
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage, win: window });
    const onSearch = vi.fn();

    function ActionOnly() {
      useShortcutAction('search.open', onSearch);
      return null;
    }

    render(
      <ShortcutProvider store={store} platform="other">
        <ActionOnly />
      </ShortcutProvider>,
    );

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: SHORTCUTS_KEY,
        newValue: JSON.stringify({ version: 1, bindings: { 'search.open': ['Control+Shift+L'] } }),
      }));
    });

    // Old default no longer triggers; cross-tab binding triggers immediately.
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(pressKey({ key: 'l', code: 'KeyL', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: SHORTCUTS_KEY, newValue: null }));
    });
    expect(pressKey({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(2);
  });

  it('omits sidebar shortcut pill, aria-keyshortcuts, and collapsed title suffix when search.open is unbound', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    store.unbind('search.open');
    const baseProps = {
      areas: [],
      tracksByArea: new Map(),
      tracks: [],
      trackGroups: { waiting: [], running: [], focus: [], pinned: [], unread: [] },
      currentPath: '/',
      onSearchConversations: vi.fn(),
      onGo: vi.fn(),
      onRequestCreateArea: vi.fn(),
      onRequestEditArea: vi.fn(),
      onDeleteArea: vi.fn(),
      onNewTrack: vi.fn(),
      onSetPinned: vi.fn(),
      onDeleteTrack: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleCollapsed: vi.fn(),
    };

    const { wrap } = readReceiptsFixture();
    const view = render(wrap(
      <ShortcutProvider store={store} platform="other">
        <Sidebar {...baseProps} collapsed={false} />
      </ShortcutProvider>,
    ));
    const expanded = screen.getByRole('button', { name: 'Search conversations' });
    expect(expanded.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(expanded.textContent).toBe('Search');

    view.rerender(wrap(
      <ShortcutProvider store={store} platform="other">
        <Sidebar {...baseProps} collapsed />
      </ShortcutProvider>,
    ));
    const collapsed = screen.getByRole('button', { name: 'Search conversations' });
    expect(collapsed.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(collapsed.getAttribute('title')).toBe('Search conversations');
  });
});
