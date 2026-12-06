import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  formatBindingsDisplay,
  formatBindingsForAria,
  matchesCommandEntry,
  normalizeKeyboardEventChord,
  type KeyChord,
  type ResolvedShortcutEntry,
  type ShortcutPlatform,
  type ShortcutScope,
} from '../../../../core/domain/shortcuts.ts';
import { openModalDialogs } from '../../ui/layer/public.tsx';
import {
  detectShortcutPlatform,
  PRESERVE_CTRL_SHORTCUTS_ATTR,
} from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { isImeKeyEvent } from '../../ui/utils/public.ts';
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from './catalog.ts';
import { createShortcutStore, type ShortcutStore, type ShortcutStoreSnapshot } from './store.ts';

// DOM query selectors must be static literals.
const preserveCtrlShortcutsSelector: `[${typeof PRESERVE_CTRL_SHORTCUTS_ATTR}]` = '[data-nc-preserve-ctrl-shortcuts]';

const EMPTY_BINDINGS: readonly KeyChord[] = Object.freeze([]);

function scopePriority(scope: ShortcutScope): number {
  return scope === 'track' ? 2 : 1;
}

type RegisteredActionState = Readonly<{
  handler: ((event: KeyboardEvent) => void) | undefined;
  allowOverSingleModal: boolean;
  overrideBrowserShortcut: boolean;
}>;

type RegisteredAction = Readonly<{
  token: number;
  commandId: string;
  getState: () => RegisteredActionState;
}>;

type ShortcutContextValue = Readonly<{
  store: ShortcutStore;
  platform: ShortcutPlatform | undefined;
  registerAction: (action: RegisteredAction) => () => void;
  nextToken: () => number;
  beginRecording: () => () => void;
}>;

const ShortcutContext = createContext<ShortcutContextValue | null>(null);

export type ShortcutProviderProps = Readonly<{
  store?: ShortcutStore;
  platform?: ShortcutPlatform;
  children: ReactNode;
}>;

export function ShortcutProvider({ store, platform, children }: ShortcutProviderProps) {
  const [fallbackStore] = useState(() => createShortcutStore({ catalog: SHORTCUT_COMMANDS }));
  const activeStore = store ?? fallbackStore;
  const actionsRef = useRef(new Map<number, RegisteredAction>());
  const nextTokenRef = useRef(1);
  const activeRecordingsRef = useRef(new Set<number>());

  const nextToken = useCallback(() => {
    const token = nextTokenRef.current;
    nextTokenRef.current += 1;
    return token;
  }, []);

  const registerAction = useCallback((action: RegisteredAction) => {
    actionsRef.current.set(action.token, action);
    return () => {
      actionsRef.current.delete(action.token);
    };
  }, []);

  const beginRecording = useCallback(() => {
    const token = nextToken();
    activeRecordingsRef.current.add(token);
    return () => {
      activeRecordingsRef.current.delete(token);
    };
  }, [nextToken]);

  // Keep cross-tab storage synchronization active for the full lifetime of the provider,
  // even when no display or settings subscriber (e.g. desktop sidebar) is mounted.
  useEffect(() => activeStore.subscribe(() => undefined), [activeStore]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyEvent(event) || activeRecordingsRef.current.size > 0) return;
      const chord = normalizeKeyboardEventChord({
        key: event.key,
        code: event.code,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        altGraph: typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'),
      });
      if (chord === null) return;
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest(preserveCtrlShortcutsSelector)) {
        return;
      }

      const { entries } = activeStore.getSnapshot();
      let winner: RegisteredAction | null = null;
      let winnerState: RegisteredActionState | null = null;
      let winnerPriority = -1;

      for (const action of actionsRef.current.values()) {
        const state = action.getState();
        if (state.handler === undefined) continue;
        const entry = entries.find((item) => item.command.id === action.commandId);
        if (entry === undefined || !matchesCommandEntry(chord, entry)) continue;
        const priority = scopePriority(entry.command.scope);
        if (
          winner === null
          || priority > winnerPriority
          || (priority === winnerPriority && action.token > winner.token)
        ) {
          winner = action;
          winnerState = state;
          winnerPriority = priority;
        }
      }

      if (winner === null || winnerState === null || winnerState.handler === undefined) return;
      const dialogs = openModalDialogs();
      const canOpen = dialogs.length === 0 || (winnerState.allowOverSingleModal && dialogs.length === 1);
      if (canOpen || winnerState.overrideBrowserShortcut) {
        event.preventDefault();
      }
      if (canOpen) {
        winnerState.handler(event);
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeStore]);

  const value = useMemo<ShortcutContextValue>(
    () => ({ store: activeStore, platform, registerAction, nextToken, beginRecording }),
    [activeStore, platform, registerAction, nextToken, beginRecording],
  );

  return <ShortcutContext.Provider value={value}>{children}</ShortcutContext.Provider>;
}

export type ShortcutActionOptions = Readonly<{
  allowOverSingleModal?: boolean;
  overrideBrowserShortcut?: boolean;
}>;

export function useShortcutAction(
  commandId: ShortcutCommandId | (string & {}),
  handler: ((event: KeyboardEvent) => void) | undefined,
  options: ShortcutActionOptions = {},
): void {
  const context = useContext(ShortcutContext);
  const { allowOverSingleModal = false, overrideBrowserShortcut = true } = options;
  const active = handler !== undefined;
  const latestRef = useRef<RegisteredActionState>({ handler, allowOverSingleModal, overrideBrowserShortcut });

  useLayoutEffect(() => {
    latestRef.current = { handler, allowOverSingleModal, overrideBrowserShortcut };
  });

  useEffect(() => {
    if (context === null || !active) return;
    const action: RegisteredAction = {
      token: context.nextToken(),
      commandId,
      getState: () => latestRef.current,
    };
    return context.registerAction(action);
  }, [context, active, commandId]);
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function nullSnapshot(): ShortcutStoreSnapshot | null {
  return null;
}

export type ShortcutDisplay = Readonly<{
  label: string | null;
  ariaKeyshortcuts: string | undefined;
  bindings: readonly KeyChord[];
}>;

export function useShortcutDisplay(commandId: ShortcutCommandId | (string & {})): ShortcutDisplay {
  const context = useContext(ShortcutContext);
  const subscribe = context?.store.subscribe ?? noopSubscribe;
  const getSnapshot = context?.store.getSnapshot ?? nullSnapshot;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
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

export type ShortcutSettingsController = Readonly<{
  entries: readonly ResolvedShortcutEntry[];
  hasCustomizations: boolean;
  platform: ShortcutPlatform;
  findConflicts: (commandId: string, chord: KeyChord) => readonly ResolvedShortcutEntry[];
  findResetConflicts: (commandId: string) => readonly ResolvedShortcutEntry[];
  bind: (commandId: string, chord: KeyChord, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  unbind: (commandId: string) => void;
  reset: (commandId: string, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  resetAll: () => void;
  beginRecording: () => () => void;
}>;

export function useShortcutSettings(): ShortcutSettingsController {
  const context = useContext(ShortcutContext);
  if (context === null) {
    throw new Error('useShortcutSettings() requires <ShortcutProvider>.');
  }
  const snapshot = useSyncExternalStore(context.store.subscribe, context.store.getSnapshot, context.store.getSnapshot);
  const platform = context.platform ?? detectShortcutPlatform();

  return useMemo<ShortcutSettingsController>(() => ({
    entries: snapshot.entries,
    hasCustomizations: snapshot.hasCustomizations,
    platform,
    findConflicts: context.store.findConflicts,
    findResetConflicts: context.store.findResetConflicts,
    bind: context.store.bind,
    unbind: context.store.unbind,
    reset: context.store.reset,
    resetAll: context.store.resetAll,
    beginRecording: context.beginRecording,
  }), [snapshot.entries, snapshot.hasCustomizations, platform, context.store, context.beginRecording]);
}
