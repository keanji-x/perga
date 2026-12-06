import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode,
} from 'react';
import {
  applyShortcutBinding, findShortcutConflicts, findShortcutResetConflicts, formatBindingsDisplay,
  formatBindingsForAria, hasShortcutCustomizations, matchesCommandEntry, normalizeKeyboardEvent,
  parseShortcutOverrides, resetAllShortcuts, resetShortcut, resolveShortcutEntries, serializeShortcutOverrides,
  unbindShortcut, type KeyChord, type ResolvedShortcutEntry, type ShortcutCommandDescriptor,
  type ShortcutOverrides, type ShortcutPlatform,
} from '../../../../core/domain/shortcuts.ts';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';
import { openModalDialogs } from '../../ui/layer/public.tsx';
import { detectShortcutPlatform, PRESERVE_CTRL_SHORTCUTS_ATTR } from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { isImeKeyEvent } from '../../ui/utils/public.ts';
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from './catalog.ts';

// DOM query selectors must be static literals.
const preserveCtrlShortcutsSelector: `[${typeof PRESERVE_CTRL_SHORTCUTS_ATTR}]` = '[data-nc-preserve-ctrl-shortcuts]';
const EMPTY_BINDINGS: readonly KeyChord[] = Object.freeze([]);
const noopSubscribe = () => () => undefined;
const nullSnapshot = (): ShortcutStoreSnapshot | null => null;

export type ShortcutStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export type ShortcutStoreWindow = Pick<Window, 'addEventListener' | 'removeEventListener'>;
export type ShortcutStoreSnapshot = Readonly<{
  overrides: ShortcutOverrides;
  entries: readonly ResolvedShortcutEntry[];
  hasCustomizations: boolean;
}>;
export type CreateShortcutStoreOptions = Readonly<{
  catalog: readonly ShortcutCommandDescriptor[];
  storage?: ShortcutStorage;
  win?: ShortcutStoreWindow;
}>;

function readInitialOverrides(storage: ShortcutStorage | undefined): ShortcutOverrides {
  if (storage === undefined) return parseShortcutOverrides(null);
  try { return parseShortcutOverrides(storage.getItem(SHORTCUTS_KEY)); } catch { return parseShortcutOverrides(null); }
}

export function createShortcutStore({ catalog, storage, win }: CreateShortcutStoreOptions) {
  const buildSnapshot = (next: ShortcutOverrides): ShortcutStoreSnapshot => Object.freeze({
    overrides: next,
    entries: resolveShortcutEntries(catalog, next),
    hasCustomizations: hasShortcutCustomizations(catalog, next),
  });

  let overrides = readInitialOverrides(storage);
  let snapshot = buildSnapshot(overrides);
  const listeners = new Set<() => void>();

  const apply = (next: ShortcutOverrides, persist: boolean) => {
    const serialized = serializeShortcutOverrides(next);
    if (serialized === serializeShortcutOverrides(overrides)) return;
    overrides = next;
    snapshot = buildSnapshot(next);
    if (persist && storage !== undefined) {
      try {
        if (Object.keys(next).length === 0) storage.removeItem(SHORTCUTS_KEY);
        else storage.setItem(SHORTCUTS_KEY, serialized);
      } catch { /* Best-effort persistence: current tab keeps updated bindings in memory. */ }
    }
    for (const listener of listeners) listener();
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== SHORTCUTS_KEY) return;
    if (event.storageArea !== null && storage !== undefined && event.storageArea !== storage) return;
    apply(parseShortcutOverrides(event.key === null ? null : event.newValue), false);
  };

  return Object.freeze({
    catalog,
    subscribe(listener: () => void): () => void {
      if (listeners.size === 0 && win !== undefined) win.addEventListener('storage', onStorage);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && win !== undefined) win.removeEventListener('storage', onStorage);
      };
    },
    getSnapshot: (): ShortcutStoreSnapshot => snapshot,
    findConflicts: (commandId: string, chord: KeyChord) => findShortcutConflicts(catalog, overrides, commandId, chord),
    findResetConflicts: (commandId: string) => findShortcutResetConflicts(catalog, overrides, commandId),
    bind: (commandId: string, chord: KeyChord, options?: Readonly<{ replaceConflicts?: boolean }>) =>
      apply(applyShortcutBinding(catalog, overrides, commandId, chord, options), true),
    unbind: (commandId: string) => apply(unbindShortcut(catalog, overrides, commandId), true),
    reset: (commandId: string, options?: Readonly<{ replaceConflicts?: boolean }>) =>
      apply(resetShortcut(overrides, commandId, { catalog, replaceConflicts: options?.replaceConflicts }), true),
    resetAll: () => apply(resetAllShortcuts(overrides, catalog), true),
  });
}

export type ShortcutStore = ReturnType<typeof createShortcutStore>;

type RegisteredActionState = Readonly<{
  handler: ((event: KeyboardEvent) => void) | undefined;
  allowOverSingleModal: boolean;
  overrideBrowserShortcut: boolean;
}>;
type RegisteredAction = Readonly<{ token: number; commandId: string; getState: () => RegisteredActionState }>;
type ShortcutContextValue = Readonly<{
  store: ShortcutStore;
  platform: ShortcutPlatform | undefined;
  registerAction: (action: RegisteredAction) => () => void;
  nextToken: () => number;
  beginRecording: () => () => void;
}>;

const ShortcutContext = createContext<ShortcutContextValue | null>(null);

export type ShortcutProviderProps = Readonly<{ store?: ShortcutStore; platform?: ShortcutPlatform; children: ReactNode }>;

export function ShortcutProvider({ store, platform, children }: ShortcutProviderProps) {
  const [fallbackStore] = useState(() => createShortcutStore({ catalog: SHORTCUT_COMMANDS }));
  const activeStore = store ?? fallbackStore;
  const actionsRef = useRef(new Map<number, RegisteredAction>());
  const nextTokenRef = useRef(1);
  const activeRecordingsRef = useRef(new Set<number>());

  // Keep cross-tab storage synchronization active even when no display/settings subscriber is mounted.
  useEffect(() => activeStore.subscribe(() => undefined), [activeStore]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyEvent(event) || activeRecordingsRef.current.size > 0) return;
      const chord = normalizeKeyboardEvent(event);
      if (chord === null) return;
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest(preserveCtrlShortcutsSelector)) return;

      const { entries } = activeStore.getSnapshot();
      let winner: RegisteredAction | null = null;
      let winnerState: RegisteredActionState | null = null;
      let winnerPriority = -1;

      for (const action of actionsRef.current.values()) {
        const state = action.getState();
        if (state.handler === undefined) continue;
        const entry = entries.find((item) => item.command.id === action.commandId);
        if (entry === undefined || !matchesCommandEntry(chord, entry)) continue;
        const priority = entry.command.scope === 'track' ? 2 : 1;
        if (winner === null || priority > winnerPriority || (priority === winnerPriority && action.token > winner.token)) {
          winner = action;
          winnerState = state;
          winnerPriority = priority;
        }
      }

      if (winner === null || winnerState?.handler === undefined) return;
      const dialogs = openModalDialogs();
      const canOpen = dialogs.length === 0 || (winnerState.allowOverSingleModal && dialogs.length === 1);
      if (canOpen || winnerState.overrideBrowserShortcut) event.preventDefault();
      if (canOpen) winnerState.handler(event);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeStore]);

  const value = useMemo<ShortcutContextValue>(() => {
    const nextToken = () => nextTokenRef.current++;
    return {
      store: activeStore,
      platform,
      nextToken,
      registerAction: (action) => {
        actionsRef.current.set(action.token, action);
        return () => { actionsRef.current.delete(action.token); };
      },
      beginRecording: () => {
        const token = nextToken();
        activeRecordingsRef.current.add(token);
        return () => { activeRecordingsRef.current.delete(token); };
      },
    };
  }, [activeStore, platform]);

  return <ShortcutContext.Provider value={value}>{children}</ShortcutContext.Provider>;
}

export type ShortcutActionOptions = Readonly<{ allowOverSingleModal?: boolean; overrideBrowserShortcut?: boolean }>;

export function useShortcutAction(
  commandId: ShortcutCommandId | (string & {}),
  handler: ((event: KeyboardEvent) => void) | undefined,
  options: ShortcutActionOptions = {},
): void {
  const context = useContext(ShortcutContext);
  const { allowOverSingleModal = false, overrideBrowserShortcut = true } = options;
  const active = handler !== undefined;
  const latestRef = useRef<RegisteredActionState>({ handler, allowOverSingleModal, overrideBrowserShortcut });

  useLayoutEffect(() => { latestRef.current = { handler, allowOverSingleModal, overrideBrowserShortcut }; });

  useEffect(() => {
    if (context === null || !active) return;
    return context.registerAction({ token: context.nextToken(), commandId, getState: () => latestRef.current });
  }, [context, active, commandId]);
}

export type ShortcutDisplay = Readonly<{ label: string | null; ariaKeyshortcuts: string | undefined; bindings: readonly KeyChord[] }>;

export function useShortcutDisplay(commandId: ShortcutCommandId | (string & {})): ShortcutDisplay {
  const context = useContext(ShortcutContext);
  const snapshot = useSyncExternalStore(
    context?.store.subscribe ?? noopSubscribe,
    context?.store.getSnapshot ?? nullSnapshot,
    context?.store.getSnapshot ?? nullSnapshot,
  );
  const platform = context?.platform ?? detectShortcutPlatform();
  const bindings = snapshot !== null
    ? (snapshot.entries.find((entry) => entry.command.id === commandId)?.effectiveBindings ?? EMPTY_BINDINGS)
    : (SHORTCUT_COMMANDS.find((command) => command.id === commandId)?.defaultBindings ?? EMPTY_BINDINGS);

  return useMemo<ShortcutDisplay>(() => ({
    label: formatBindingsDisplay(bindings, platform),
    ariaKeyshortcuts: formatBindingsForAria(bindings),
    bindings,
  }), [bindings, platform]);
}

export type ShortcutSettingsState = Readonly<{
  store: ShortcutStore;
  snapshot: ShortcutStoreSnapshot;
  platform: ShortcutPlatform;
  beginRecording: () => () => void;
}>;

export function useShortcutSettings(): ShortcutSettingsState {
  const context = useContext(ShortcutContext);
  if (context === null) throw new Error('useShortcutSettings() requires <ShortcutProvider>.');
  const snapshot = useSyncExternalStore(context.store.subscribe, context.store.getSnapshot, context.store.getSnapshot);
  const platform = context.platform ?? detectShortcutPlatform();
  return useMemo<ShortcutSettingsState>(
    () => ({ store: context.store, snapshot, platform, beginRecording: context.beginRecording }),
    [context.store, snapshot, platform, context.beginRecording],
  );
}
