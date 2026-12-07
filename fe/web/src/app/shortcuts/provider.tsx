import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import {
  applyBinding, defaultBindingOf, EMPTY_OVERRIDES, formatBindingAria, formatBindingDisplay, matchesBinding, mayBeShortcutEvent,
  normalizeKeyboardEvent, overridesEqual, parseShortcutOverrides, resetCommand,
  resolveShortcutEntries, serializeShortcutOverrides, unbindCommand,
  type EffectiveBinding, type KeyChord, type ResolvedShortcutEntry, type ShortcutCatalog, type ShortcutOverrides, type ShortcutPlatform,
} from '../../../../core/domain/shortcuts.ts';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';
import { openModalDialogs } from '../../ui/layer/public.tsx';
import { detectShortcutPlatform, PRESERVE_CTRL_SHORTCUTS_ATTR, RECORDING_SHORTCUT_ATTR } from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { isImeKeyEvent } from '../../ui/utils/public.ts';
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from './catalog.ts';

const preserveCtrlSelector: `[${typeof PRESERVE_CTRL_SHORTCUTS_ATTR}]` = '[data-nc-preserve-ctrl-shortcuts]';
const recordingSelector: `[${typeof RECORDING_SHORTCUT_ATTR}]` = '[data-nc-shortcut-recording]';
const noopSubscribe = () => () => undefined;
const nullSnapshot = (): ShortcutStoreSnapshot | null => null;

export type ShortcutStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type ShortcutStoreWindow = Pick<Window, 'addEventListener' | 'removeEventListener'>;
export type ShortcutStoreSnapshot = Readonly<{ overrides: ShortcutOverrides; entries: readonly ResolvedShortcutEntry[]; hasCustomizations: boolean }>;
export type CreateShortcutStoreOptions = Readonly<{ catalog: ShortcutCatalog; storage?: ShortcutStorage; win?: ShortcutStoreWindow }>;
export type ShortcutActionOptions = Readonly<{ allowOverSingleModal?: boolean; overrideBrowserShortcut?: boolean }>;

export function createShortcutStore({ catalog, storage, win }: CreateShortcutStoreOptions) {
  const snap = (next: ShortcutOverrides): ShortcutStoreSnapshot => {
    const entries = resolveShortcutEntries(catalog, next);
    return { overrides: next, entries, hasCustomizations: entries.some((e) => e.isCustomized) };
  };
  let overrides = (() => {
    try { return parseShortcutOverrides(storage?.getItem(SHORTCUTS_KEY), catalog); } catch { return parseShortcutOverrides(null, catalog); }
  })();
  let snapshot = snap(overrides);
  const listeners = new Set<() => void>();
  const apply = (next: ShortcutOverrides, persist: boolean) => {
    if (overridesEqual(next, overrides)) return;
    overrides = next; snapshot = snap(next);
    if (persist && storage !== undefined) {
      try {
        if (Object.keys(next).length === 0) storage.removeItem(SHORTCUTS_KEY);
        else storage.setItem(SHORTCUTS_KEY, serializeShortcutOverrides(next));
      } catch { /* Best-effort persistence: current tab keeps updated bindings in memory. */ }
    }
    for (const listener of listeners) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if ((event.key !== null && event.key !== SHORTCUTS_KEY) || (event.storageArea !== null && storage !== undefined && event.storageArea !== storage)) return;
    apply(parseShortcutOverrides(event.key === null ? null : event.newValue, catalog), false);
  };
  return {
    catalog,
    subscribe: (listener: () => void): (() => void) => {
      if (listeners.size === 0 && win !== undefined) win.addEventListener('storage', onStorage);
      listeners.add(listener);
      return () => { listeners.delete(listener); if (listeners.size === 0 && win !== undefined) win.removeEventListener('storage', onStorage); };
    },
    getSnapshot: (): ShortcutStoreSnapshot => snapshot,
    bind: (id: string, chord: KeyChord, replace = false) => apply(applyBinding(catalog, overrides, id, chord, replace), true),
    unbind: (id: string) => apply(unbindCommand(catalog, overrides, id), true),
    reset: (id: string, replace = false) => apply(resetCommand(catalog, overrides, id, replace), true),
    resetAll: () => apply(EMPTY_OVERRIDES, true),
  };
}

export type ShortcutStore = ReturnType<typeof createShortcutStore>;
type RegisteredAction = { readonly commandId: string; handler: (e: KeyboardEvent) => void; allowOverSingleModal: boolean; overrideBrowserShortcut: boolean };
const ShortcutContext = createContext<Readonly<{ store: ShortcutStore; platform?: ShortcutPlatform; registerAction: (a: RegisteredAction) => () => void }> | null>(null);

export function ShortcutProvider({ store, platform, children }: Readonly<{ store?: ShortcutStore; platform?: ShortcutPlatform; children: ReactNode }>) {
  const [fallbackStore] = useState(() => createShortcutStore({ catalog: SHORTCUT_COMMANDS }));
  const activeStore = store ?? fallbackStore;
  const actionsRef = useRef(new Set<RegisteredAction>());
  useEffect(() => activeStore.subscribe(() => undefined), [activeStore]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!mayBeShortcutEvent(event) || isImeKeyEvent(event)) return;
      const active = document.activeElement;
      if (active?.closest(recordingSelector) || (event.ctrlKey && !event.metaKey && active?.closest(preserveCtrlSelector))) return;
      const chord = normalizeKeyboardEvent(event);
      if (chord === null) return;
      const { entries } = activeStore.getSnapshot();
      let winner: RegisteredAction | null = null;
      for (const action of actionsRef.current) {
        const entry = entries.find((item) => item.command.id === action.commandId);
        if (entry !== undefined && matchesBinding(chord, entry.binding)) winner = action;
      }
      if (winner === null) return;
      const dialogs = openModalDialogs();
      const canOpen = dialogs.length === 0 || (winner.allowOverSingleModal && dialogs.length === 1);
      if (canOpen || winner.overrideBrowserShortcut) event.preventDefault();
      if (canOpen) winner.handler(event);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeStore]);
  const value = useMemo(() => ({
    store: activeStore, platform,
    registerAction: (action: RegisteredAction) => { actionsRef.current.add(action); return () => { actionsRef.current.delete(action); }; },
  }), [activeStore, platform]);
  return <ShortcutContext.Provider value={value}>{children}</ShortcutContext.Provider>;
}

export function useShortcutAction(commandId: ShortcutCommandId | (string & {}), handler: ((e: KeyboardEvent) => void) | undefined, options: ShortcutActionOptions = {}): void {
  const context = useContext(ShortcutContext);
  const { allowOverSingleModal = false, overrideBrowserShortcut = true } = options;
  const actionRef = useRef<RegisteredAction | null>(null);
  const active = handler !== undefined;
  useLayoutEffect(() => {
    if (context === null || !active) return;
    const action: RegisteredAction = { commandId, handler: () => undefined, allowOverSingleModal: false, overrideBrowserShortcut: true };
    actionRef.current = action;
    const unregister = context.registerAction(action);
    return () => { actionRef.current = null; unregister(); };
  }, [context, active, commandId]);
  useLayoutEffect(() => {
    if (actionRef.current !== null && handler !== undefined) Object.assign(actionRef.current, { handler, allowOverSingleModal, overrideBrowserShortcut });
  });
}

export function useShortcutDisplay(commandId: ShortcutCommandId | (string & {})) {
  const context = useContext(ShortcutContext);
  const snapshot = useSyncExternalStore(context?.store.subscribe ?? noopSubscribe, context?.store.getSnapshot ?? nullSnapshot, context?.store.getSnapshot ?? nullSnapshot);
  const platform = context?.platform ?? detectShortcutPlatform();
  return useMemo(() => {
    const cmd = SHORTCUT_COMMANDS.find((c) => c.id === commandId);
    const binding: EffectiveBinding = snapshot !== null
      ? (snapshot.entries.find((e) => e.command.id === commandId)?.binding ?? null)
      : (cmd ? defaultBindingOf(cmd) : null);
    return { label: formatBindingDisplay(binding, platform), ariaKeyshortcuts: formatBindingAria(binding) };
  }, [snapshot, commandId, platform]);
}

export function useShortcutSettings() {
  const context = useContext(ShortcutContext);
  if (context === null) throw new Error('useShortcutSettings() requires <ShortcutProvider>.');
  const snapshot = useSyncExternalStore(context.store.subscribe, context.store.getSnapshot, context.store.getSnapshot);
  const platform = context.platform ?? detectShortcutPlatform();
  return useMemo(() => ({ store: context.store, snapshot, platform }), [context.store, snapshot, platform]);
}
