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
import { createShortcutStore, SHORTCUT_COMMANDS, ShortcutProvider, useShortcutAction, useShortcutDisplay, useShortcutSettings, type ShortcutStorage } from './public.ts';

afterEach(() => { cleanup(); document.body.replaceChildren(); vi.restoreAllMocks(); });

function memStorage(): ShortcutStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
}
function appendModal() {
  const d = document.createElement('div');
  d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
  vi.spyOn(d, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
  document.body.append(d); return d;
}
function press(init: KeyboardEventInit, target: EventTarget = window) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(e); });
  return e;
}
function ConnectedPane() {
  const { store, snapshot, platform } = useShortcutSettings();
  return <ShortcutsPane entries={snapshot.entries} hasCustomizations={snapshot.hasCustomizations} platform={platform} actions={store} />;
}

describe('ShortcutProvider dispatcher, recording guard, cross-tab sync, and discovery', () => {
  it('auto-discovers an unmounted default-unbound command in Settings and activates it on mount', async () => {
    const catalog: readonly ShortcutCommandDescriptor[] = [...SHORTCUT_COMMANDS, { id: 'report.openRecent', label: 'Open recent report', category: 'Reports' }];
    const storage = memStorage();
    const store = createShortcutStore({ catalog, storage });
    const onRecent = vi.fn();
    function Feature() {
      useShortcutAction('report.openRecent', onRecent);
      return <output data-testid="lbl">{useShortcutDisplay('report.openRecent').label ?? 'none'}</output>;
    }
    const view = render(<ShortcutProvider store={store} platform="other"><ConnectedPane /></ShortcutProvider>);
    const rec = screen.getByRole('button', { name: 'Open recent report shortcut' });
    expect(rec.textContent).toBe('Not set');
    await userEvent.click(rec);
    fireEvent.keyDown(rec, { key: 'r', code: 'KeyR', ctrlKey: true, altKey: true });
    expect(rec.textContent).toBe('Ctrl+Alt+R');
    expect(storage.map.get(SHORTCUTS_KEY)).toContain('"report.openRecent":"Control+Alt+R"');
    expect(press({ key: 'r', code: 'KeyR', ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);

    view.rerender(<ShortcutProvider store={store} platform="other"><ConnectedPane /><Feature /></ShortcutProvider>);
    expect(screen.getByTestId('lbl').textContent).toBe('Ctrl+Alt+R');
    expect(press({ key: 'r', code: 'KeyR', ctrlKey: true, altKey: true }).defaultPrevented).toBe(true);
    expect(onRecent).toHaveBeenCalledTimes(1);
  });

  it('handles fast-path typing, dual-mod, Shift+/, repeat, capture, terminal Ctrl, IME, and modals', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    const received: KeyboardEvent[] = [];
    const onToggle = vi.fn();
    function Commands({ allowOverSingleModal }: Readonly<{ allowOverSingleModal: boolean }>) {
      useShortcutAction('search.open', (e) => { received.push(e); }, { allowOverSingleModal });
      useShortcutAction('track.toggleReport', onToggle, { overrideBrowserShortcut: false });
      return null;
    }
    const view = render(<ShortcutProvider store={store} platform="other"><Commands allowOverSingleModal={false} /></ShortcutProvider>);

    expect(press({ key: 'k', code: 'KeyK' }).defaultPrevented).toBe(false);
    expect(press({ key: 'K', code: 'KeyK', metaKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }).defaultPrevented).toBe(true);
    const rep = press({ key: 'k', code: 'KeyK', ctrlKey: true, repeat: true });
    expect(received.at(-1)).toBe(rep);
    const input = document.createElement('input'); document.body.append(input);
    input.addEventListener('keydown', (e) => e.stopPropagation());
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }, input).defaultPrevented).toBe(true);
    expect(received).toHaveLength(4);

    expect(press({ key: '/', code: 'Digit7', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: '?', code: 'Slash', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 229 }).defaultPrevented).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);

    const term = document.createElement('div'); term.setAttribute(PRESERVE_CTRL_SHORTCUTS_ATTR, '');
    const ta = document.createElement('textarea'); term.append(ta); document.body.append(term); ta.focus();
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }, ta).defaultPrevented).toBe(false);
    expect(press({ key: 'k', code: 'KeyK', metaKey: true }, ta).defaultPrevented).toBe(true);
    ta.blur(); term.remove();

    const m1 = appendModal();
    expect(press({ key: '/', code: 'Slash', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(received).toHaveLength(5);
    view.rerender(<ShortcutProvider store={store} platform="other"><Commands allowOverSingleModal /></ShortcutProvider>);
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(received).toHaveLength(6);
    const m2 = appendModal();
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(received).toHaveLength(6);
    m1.remove(); m2.remove();
  });

  it('suppresses app shortcuts via data-nc-shortcut-recording, keeps Dialog open on Escape, and syncs storage', async () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage: memStorage(), win: window });
    const onSearch = vi.fn();
    const onClose = vi.fn();
    function Host() {
      useShortcutAction('search.open', onSearch, { allowOverSingleModal: true });
      return <Dialog purpose="form" origin={{ kind: 'surface-center' }} open title="Settings" onClose={onClose}><ConnectedPane /></Dialog>;
    }
    render(<ShortcutProvider store={store} platform="other"><Host /></ShortcutProvider>);
    const fileRec = screen.getByRole('button', { name: 'Open a file shortcut' });
    await userEvent.click(fileRec);
    press({ key: 'k', code: 'KeyK', ctrlKey: true }, fileRec);
    expect(onSearch).not.toHaveBeenCalled();
    expect(screen.getByText(/Ctrl\+K is already assigned to Search conversations\./)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(fileRec);
    press({ key: 'Escape', code: 'Escape' }, fileRec);
    expect(fileRec.textContent).toBe('Ctrl+P');
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: SHORTCUTS_KEY, newValue: JSON.stringify({ version: 1, bindings: { 'search.open': 'Control+Shift+L' } }) }));
    });
    expect(press({ key: 'k', code: 'KeyK', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'l', code: 'KeyL', ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it('omits sidebar shortcut pill, aria-keyshortcuts, and collapsed title suffix when unbound', () => {
    const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS });
    store.unbind('search.open');
    const props = {
      areas: [], tracksByArea: new Map(), tracks: [], trackGroups: { waiting: [], running: [], focus: [], pinned: [], unread: [] }, currentPath: '/',
      onSearchConversations: vi.fn(), onGo: vi.fn(), onRequestCreateArea: vi.fn(), onRequestEditArea: vi.fn(), onDeleteArea: vi.fn(),
      onNewTrack: vi.fn(), onSetPinned: vi.fn(), onDeleteTrack: vi.fn(), onOpenSettings: vi.fn(), onToggleCollapsed: vi.fn(),
    };
    const { wrap } = readReceiptsFixture();
    const view = render(wrap(<ShortcutProvider store={store} platform="other"><Sidebar {...props} collapsed={false} /></ShortcutProvider>));
    const expanded = screen.getByRole('button', { name: 'Search conversations' });
    expect([expanded.getAttribute('aria-keyshortcuts'), expanded.textContent]).toEqual([null, 'Search']);
    view.rerender(wrap(<ShortcutProvider store={store} platform="other"><Sidebar {...props} collapsed /></ShortcutProvider>));
    const collapsed = screen.getByRole('button', { name: 'Search conversations' });
    expect([collapsed.getAttribute('aria-keyshortcuts'), collapsed.getAttribute('title')]).toEqual([null, 'Search conversations']);
  });
});
