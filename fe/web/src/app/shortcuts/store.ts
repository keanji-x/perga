import {
  applyShortcutBinding,
  findShortcutConflicts,
  findShortcutResetConflicts,
  hasShortcutCustomizations,
  parseShortcutOverrides,
  resetAllShortcuts,
  resetShortcut,
  resolveShortcutEntries,
  serializeShortcutOverrides,
  unbindShortcut,
  type KeyChord,
  type ResolvedShortcutEntry,
  type ShortcutCommandDescriptor,
  type ShortcutOverrides,
} from '../../../../core/domain/shortcuts.ts';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';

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
  try {
    return parseShortcutOverrides(storage.getItem(SHORTCUTS_KEY));
  } catch {
    return parseShortcutOverrides(null);
  }
}

export function createShortcutStore({ catalog, storage, win }: CreateShortcutStoreOptions) {
  let overrides: ShortcutOverrides = readInitialOverrides(storage);
  let snapshot: ShortcutStoreSnapshot = Object.freeze({
    overrides,
    entries: resolveShortcutEntries(catalog, overrides),
    hasCustomizations: hasShortcutCustomizations(catalog, overrides),
  });
  const listeners = new Set<() => void>();

  const rebuildSnapshot = (nextOverrides: ShortcutOverrides) => {
    overrides = nextOverrides;
    snapshot = Object.freeze({
      overrides,
      entries: resolveShortcutEntries(catalog, overrides),
      hasCustomizations: hasShortcutCustomizations(catalog, overrides),
    });
  };

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const commit = (nextOverrides: ShortcutOverrides) => {
    if (serializeShortcutOverrides(nextOverrides) === serializeShortcutOverrides(overrides)) return;
    rebuildSnapshot(nextOverrides);
    if (storage !== undefined) {
      try {
        if (Object.keys(nextOverrides).length === 0) {
          storage.removeItem(SHORTCUTS_KEY);
        } else {
          storage.setItem(SHORTCUTS_KEY, serializeShortcutOverrides(nextOverrides));
        }
      } catch {
        // Best-effort persistence: current tab keeps the updated bindings in memory.
      }
    }
    notify();
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== SHORTCUTS_KEY) return;
    if (event.storageArea !== null && storage !== undefined && event.storageArea !== storage) return;
    const raw = event.key === null ? null : event.newValue;
    const nextOverrides = parseShortcutOverrides(raw);
    if (serializeShortcutOverrides(nextOverrides) === serializeShortcutOverrides(overrides)) return;
    rebuildSnapshot(nextOverrides);
    notify();
  };

  return Object.freeze({
    catalog,
    subscribe(listener: () => void): () => void {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty && win !== undefined) {
        win.addEventListener('storage', onStorage);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && win !== undefined) {
          win.removeEventListener('storage', onStorage);
        }
      };
    },
    getSnapshot(): ShortcutStoreSnapshot {
      return snapshot;
    },
    getEntry(commandId: string): ResolvedShortcutEntry | undefined {
      return snapshot.entries.find((entry) => entry.command.id === commandId);
    },
    findConflicts(commandId: string, chord: KeyChord): readonly ResolvedShortcutEntry[] {
      return findShortcutConflicts(catalog, overrides, commandId, chord);
    },
    findResetConflicts(commandId: string): readonly ResolvedShortcutEntry[] {
      return findShortcutResetConflicts(catalog, overrides, commandId);
    },
    bind(commandId: string, chord: KeyChord, options?: Readonly<{ replaceConflicts?: boolean }>): void {
      commit(applyShortcutBinding(catalog, overrides, commandId, chord, options));
    },
    unbind(commandId: string): void {
      commit(unbindShortcut(catalog, overrides, commandId));
    },
    reset(commandId: string, options?: Readonly<{ replaceConflicts?: boolean }>): void {
      commit(resetShortcut(overrides, commandId, { catalog, replaceConflicts: options?.replaceConflicts }));
    },
    resetAll(): void {
      commit(resetAllShortcuts(overrides, catalog));
    },
  });
}

export type ShortcutStore = ReturnType<typeof createShortcutStore>;
