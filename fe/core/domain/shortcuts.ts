import { z } from 'zod';

export type ShortcutPlatform = 'apple' | 'other';
export type ShortcutScope = 'global' | 'track';

export type KeyChord = Readonly<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean; key: string }>;

export type ShortcutCommandDescriptor = Readonly<{
  id: string;
  label: string;
  description?: string;
  category: string;
  scope: ShortcutScope;
  defaultBindings: readonly KeyChord[];
  /** When true, uncustomized defaults also accept Shift if the key matches (e.g. non-US Shift+7 -> `/`). */
  allowShiftForDefault?: boolean;
}>;

export type ShortcutOverrides = Readonly<Record<string, readonly KeyChord[]>>;

export type ResolvedShortcutEntry = Readonly<{
  command: ShortcutCommandDescriptor;
  effectiveBindings: readonly KeyChord[];
  isCustomized: boolean;
}>;

export type ChordValidationResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;

export type KeyboardEventChordInput = Readonly<{
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altGraph?: boolean;
  getModifierState?: (key: string) => boolean;
}>;

export type MatchEffectiveBindingsOptions = Readonly<{ allowShift?: boolean }>;

const IGNORED_KEYS: Readonly<Record<string, true>> = Object.freeze({
  control: true, ctrl: true, shift: true, alt: true, option: true,
  meta: true, cmd: true, command: true, os: true, altgraph: true,
  dead: true, unidentified: true, process: true,
});

const MODIFIER_ALIASES: Readonly<Record<string, 'ctrl' | 'alt' | 'shift' | 'meta'>> = Object.freeze({
  control: 'ctrl', ctrl: 'ctrl', alt: 'alt', option: 'alt',
  shift: 'shift', meta: 'meta', cmd: 'meta', command: 'meta',
});

const CODE_PUNCTUATION_FALLBACK: Readonly<Record<string, string>> = Object.freeze({
  Slash: '/', Period: '.', Comma: ',', BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'", Minus: '-', Equal: '=', Backquote: '`',
});

const NAMED_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ' ': 'Space', space: 'Space', spacebar: 'Space', esc: 'Escape', escape: 'Escape',
  return: 'Enter', enter: 'Enter', tab: 'Tab', backspace: 'Backspace', del: 'Delete', delete: 'Delete',
  arrowup: 'ArrowUp', up: 'ArrowUp', arrowdown: 'ArrowDown', down: 'ArrowDown',
  arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowright: 'ArrowRight', right: 'ArrowRight',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', plus: 'Plus', '+': 'Plus',
});

const SHARED_KEY_DISPLAY: Readonly<Record<string, string>> = Object.freeze({
  Escape: 'Esc', Delete: 'Del', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  PageUp: 'PgUp', PageDown: 'PgDn', Plus: '+',
});

const APPLE_KEY_DISPLAY_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  Enter: '↵', Tab: '⇥', Backspace: '⌫', Delete: '⌦', Home: '↖', End: '↘', PageUp: '⇞', PageDown: '⇟',
});

const EMPTY_OVERRIDES: ShortcutOverrides = Object.freeze({});
const EMPTY_CHORDS: readonly KeyChord[] = Object.freeze([]);
const EMPTY_ENTRIES: readonly ResolvedShortcutEntry[] = Object.freeze([]);

const shortcutStorageEnvelopeSchema = z.object({
  version: z.literal(1),
  bindings: z.record(z.string(), z.unknown()),
});

function isForbiddenRecordKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function isPrintableAsciiChar(value: string): boolean {
  return value.length === 1 && value.charCodeAt(0) >= 0x21 && value.charCodeAt(0) <= 0x7e;
}

function deriveKeyFromCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter !== null) return letter[1];
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit !== null) return digit[1];
  return Object.hasOwn(CODE_PUNCTUATION_FALLBACK, code) ? CODE_PUNCTUATION_FALLBACK[code] : null;
}

function normalizeKeyToken(raw: string): string | null {
  if (raw.length === 0) return null;
  const lower = raw.toLowerCase();
  if (Object.hasOwn(IGNORED_KEYS, lower)) return null;
  if (Object.hasOwn(NAMED_KEY_ALIASES, lower)) return NAMED_KEY_ALIASES[lower];
  const fnMatch = /^f([1-9]|1[0-2])$/i.exec(raw);
  if (fnMatch !== null) return `F${fnMatch[1]}`;
  if (/^[a-z]$/i.test(raw)) return raw.toUpperCase();
  return isPrintableAsciiChar(raw) ? raw : null;
}

export function normalizeKeyboardEvent(event: KeyboardEventChordInput): KeyChord | null {
  // Never hijack Windows/European AltGr text entry (Ctrl+Alt typing '@', '€', '~', etc.).
  const isAltGraph = event.altGraph ?? (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'));
  if (isAltGraph || event.key.length === 0) return null;

  const lowerKey = event.key.toLowerCase();
  if (lowerKey === 'dead') {
    if (!event.altKey) return null;
  } else if (Object.hasOwn(IGNORED_KEYS, lowerKey)) {
    return null;
  }

  const code = event.code ?? '';
  let resolvedKey: string | null = null;

  if (event.altKey) {
    // Prefer ASCII letters/digits so non-QWERTY layouts keep their logical key (Alt+A stays Alt+A),
    // while macOS Option+Key composed symbols and 'Dead' fall back to physical event.code.
    if (/^[a-z0-9]$/i.test(event.key)) {
      resolvedKey = event.key.toUpperCase();
    } else if (lowerKey === 'dead' || !isPrintableAsciiChar(event.key)) {
      resolvedKey = deriveKeyFromCode(code);
    }
  }

  // With Shift+Digit, browsers emit shifted symbols ('!' for Shift+1).
  // Keep '/' as '/' so non-US layouts where Shift+7 produces '/' still match Ctrl+/.
  if (resolvedKey === null && event.shiftKey && event.key !== '/') {
    const digit = /^Digit([0-9])$/.exec(code);
    if (digit !== null) resolvedKey = digit[1];
  }

  resolvedKey ??= normalizeKeyToken(event.key);
  if (resolvedKey === null) return null;

  return Object.freeze({
    ctrl: Boolean(event.ctrlKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
    meta: Boolean(event.metaKey),
    key: resolvedKey,
  });
}

export function serializeKeyChord(chord: KeyChord): string {
  return [chord.ctrl && 'Control', chord.alt && 'Alt', chord.shift && 'Shift', chord.meta && 'Meta', chord.key]
    .filter(Boolean)
    .join('+');
}

export function parseKeyChord(raw: string): KeyChord | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const segments = trimmed.split('+');
  if (segments.some((segment) => segment.length === 0)) return null;
  const keySegment = segments.at(-1);
  if (keySegment === undefined) return null;

  const mods = { ctrl: false, alt: false, shift: false, meta: false };
  for (let index = 0; index < segments.length - 1; index += 1) {
    const token = segments[index].toLowerCase();
    if (!Object.hasOwn(MODIFIER_ALIASES, token)) return null;
    const field = MODIFIER_ALIASES[token];
    if (mods[field]) return null;
    mods[field] = true;
  }

  const key = normalizeKeyToken(keySegment);
  return key === null ? null : Object.freeze({ ...mods, key });
}

export function keyChordEquals(a: KeyChord, b: KeyChord): boolean {
  return a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta && a.key === b.key;
}

function bindingListsEqual(a: readonly KeyChord[], b: readonly KeyChord[]): boolean {
  return a.length === b.length && a.every((chord, index) => keyChordEquals(chord, b[index]));
}

function findDualModifierPair(bindings: readonly KeyChord[]): Readonly<{ ctrl: KeyChord; meta: KeyChord }> | null {
  if (bindings.length !== 2) return null;
  const ctrl = bindings.find((b) => b.ctrl && !b.meta);
  const meta = bindings.find((b) => b.meta && !b.ctrl);
  if (ctrl === undefined || meta === undefined) return null;
  return ctrl.key === meta.key && ctrl.alt === meta.alt && ctrl.shift === meta.shift ? { ctrl, meta } : null;
}

export function isDefaultRestoreChord(command: ShortcutCommandDescriptor | undefined, chord: KeyChord): boolean {
  if (command === undefined) return false;
  if (command.defaultBindings.length === 1) return keyChordEquals(chord, command.defaultBindings[0]);
  return findDualModifierPair(command.defaultBindings) !== null
    && command.defaultBindings.some((binding) => keyChordEquals(binding, chord));
}

export function validateCustomChord(chord: KeyChord): ChordValidationResult {
  if (chord.key === 'Escape') {
    return Object.freeze({ ok: false, reason: 'Escape is reserved for canceling and closing dialogs.' });
  }
  if (/^F([1-9]|1[0-2])$/.test(chord.key)) return Object.freeze({ ok: true });
  if (!chord.ctrl && !chord.meta && !chord.alt) {
    return Object.freeze({ ok: false, reason: 'Include Ctrl, Alt, or Cmd/Meta, or use a function key (F1–F12).' });
  }
  return Object.freeze({ ok: true });
}

export function scopesOverlap(a: ShortcutScope, b: ShortcutScope): boolean {
  return a === 'global' || b === 'global' || a === b;
}

export function parseShortcutOverrides(raw: string | null | undefined): ShortcutOverrides {
  if (typeof raw !== 'string' || raw.trim().length === 0) return EMPTY_OVERRIDES;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return EMPTY_OVERRIDES;
  }
  const envelope = shortcutStorageEnvelopeSchema.safeParse(decoded);
  if (!envelope.success) return EMPTY_OVERRIDES;

  const result: Record<string, readonly KeyChord[]> = {};
  for (const [commandId, candidate] of Object.entries(envelope.data.bindings)) {
    if (commandId.length === 0 || isForbiddenRecordKey(commandId) || !Array.isArray(candidate)) continue;
    if (candidate.length === 0) {
      result[commandId] = EMPTY_CHORDS;
      continue;
    }
    const chords: KeyChord[] = [];
    for (const item of candidate) {
      if (typeof item !== 'string') continue;
      const parsed = parseKeyChord(item);
      if (parsed === null || !validateCustomChord(parsed).ok) continue;
      if (!chords.some((existing) => keyChordEquals(existing, parsed))) chords.push(parsed);
    }
    if (chords.length > 0) result[commandId] = Object.freeze(chords);
  }
  return Object.freeze(result);
}

export function serializeShortcutOverrides(overrides: ShortcutOverrides): string {
  const bindings: Record<string, string[]> = {};
  for (const [commandId, chords] of Object.entries(overrides)) {
    if (commandId.length === 0 || isForbiddenRecordKey(commandId)) continue;
    bindings[commandId] = chords.map(serializeKeyChord);
  }
  return JSON.stringify({ version: 1, bindings });
}

export function resolveShortcutEntries(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
): readonly ResolvedShortcutEntry[] {
  return Object.freeze(
    catalog.map((command) => {
      const hasOverride = Object.hasOwn(overrides, command.id);
      const effectiveBindings = hasOverride ? overrides[command.id] : command.defaultBindings;
      const isCustomized = hasOverride && !bindingListsEqual(effectiveBindings, command.defaultBindings);
      return Object.freeze({ command, effectiveBindings, isCustomized });
    }),
  );
}

export function matchesEffectiveBindings(
  chord: KeyChord,
  bindings: readonly KeyChord[],
  options: MatchEffectiveBindingsOptions = {},
): boolean {
  // Preserve dual-modifier compatibility: when both Control+<k> and Meta+<k> are active, match Control+Meta+<k>.
  const matchesSingle = (c: KeyChord): boolean =>
    bindings.some((b) => keyChordEquals(c, b))
    || (c.ctrl && c.meta
      && bindings.some((b) => keyChordEquals(b, { ...c, meta: false }))
      && bindings.some((b) => keyChordEquals(b, { ...c, ctrl: false })));

  return matchesSingle(chord) || (options.allowShift === true && chord.shift && matchesSingle({ ...chord, shift: false }));
}

export function matchesCommandEntry(chord: KeyChord, entry: ResolvedShortcutEntry): boolean {
  const allowShift = !entry.isCustomized && entry.command.allowShiftForDefault === true;
  return matchesEffectiveBindings(chord, entry.effectiveBindings, { allowShift });
}

export function formatChordForDisplay(chord: KeyChord, platform: ShortcutPlatform): string {
  const keyLabel = (platform === 'apple' && Object.hasOwn(APPLE_KEY_DISPLAY_OVERRIDES, chord.key))
    ? APPLE_KEY_DISPLAY_OVERRIDES[chord.key]
    : (Object.hasOwn(SHARED_KEY_DISPLAY, chord.key) ? SHARED_KEY_DISPLAY[chord.key] : chord.key);

  if (platform === 'apple') {
    return `${chord.ctrl ? '⌃' : ''}${chord.alt ? '⌥' : ''}${chord.shift ? '⇧' : ''}${chord.meta ? '⌘' : ''}${keyLabel}`;
  }
  return [chord.ctrl && 'Ctrl', chord.alt && 'Alt', chord.shift && 'Shift', chord.meta && 'Meta', keyLabel]
    .filter(Boolean)
    .join('+');
}

export function formatBindingsDisplay(bindings: readonly KeyChord[], platform: ShortcutPlatform): string | null {
  if (bindings.length === 0) return null;
  const pair = findDualModifierPair(bindings);
  return formatChordForDisplay(pair !== null ? (platform === 'apple' ? pair.meta : pair.ctrl) : bindings[0], platform);
}

export function formatBindingsForAria(bindings: readonly KeyChord[]): string | undefined {
  return bindings.length === 0 ? undefined : bindings.map(serializeKeyChord).join(' ');
}

function findConflictsForBindings(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  target: ShortcutCommandDescriptor,
  candidateBindings: readonly KeyChord[],
  candidateIsCustomized: boolean,
): readonly ResolvedShortcutEntry[] {
  if (candidateBindings.length === 0) return EMPTY_ENTRIES;
  const candidateEntry: ResolvedShortcutEntry = {
    command: target,
    effectiveBindings: candidateBindings,
    isCustomized: candidateIsCustomized,
  };
  return Object.freeze(
    resolveShortcutEntries(catalog, overrides).filter((entry) =>
      entry.command.id !== target.id
      && scopesOverlap(target.scope, entry.command.scope)
      && (
        candidateBindings.some((chord) => matchesCommandEntry(chord, entry))
        || entry.effectiveBindings.some((chord) => matchesCommandEntry(chord, candidateEntry))
      )),
  );
}

export function findShortcutConflicts(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  targetCommandId: string,
  candidateChord: KeyChord,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((command) => command.id === targetCommandId);
  if (target === undefined) return EMPTY_ENTRIES;
  const restoringDefault = isDefaultRestoreChord(target, candidateChord);
  return findConflictsForBindings(
    catalog,
    overrides,
    target,
    restoringDefault ? target.defaultBindings : [candidateChord],
    !restoringDefault,
  );
}

export function findShortcutResetConflicts(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  targetCommandId: string,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((command) => command.id === targetCommandId);
  return target === undefined ? EMPTY_ENTRIES : findConflictsForBindings(catalog, overrides, target, target.defaultBindings, false);
}

function unbindCommandInMap(
  next: Record<string, readonly KeyChord[]>,
  commandId: string,
  command: ShortcutCommandDescriptor | undefined,
): void {
  if (command !== undefined && command.defaultBindings.length === 0) delete next[commandId];
  else next[commandId] = EMPTY_CHORDS;
}

function clearConflictingOverrides(
  next: Record<string, readonly KeyChord[]>,
  conflicts: readonly ResolvedShortcutEntry[],
): void {
  for (const { command } of conflicts) unbindCommandInMap(next, command.id, command);
}

export function applyShortcutBinding(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  commandId: string,
  chord: KeyChord,
  options: Readonly<{ replaceConflicts?: boolean }> = {},
): ShortcutOverrides {
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  if (options.replaceConflicts) {
    clearConflictingOverrides(next, findShortcutConflicts(catalog, overrides, commandId, chord));
  }
  const command = catalog.find((item) => item.id === commandId);
  if (isDefaultRestoreChord(command, chord)) delete next[commandId];
  else next[commandId] = Object.freeze([chord]);
  return Object.freeze(next);
}

export function unbindShortcut(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  commandId: string,
): ShortcutOverrides {
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  unbindCommandInMap(next, commandId, catalog.find((item) => item.id === commandId));
  return Object.freeze(next);
}

export function resetShortcut(
  overrides: ShortcutOverrides,
  commandId: string,
  options: Readonly<{ catalog?: readonly ShortcutCommandDescriptor[]; replaceConflicts?: boolean }> = {},
): ShortcutOverrides {
  const conflicts = options.replaceConflicts === true && options.catalog !== undefined
    ? findShortcutResetConflicts(options.catalog, overrides, commandId)
    : EMPTY_ENTRIES;
  if (!Object.hasOwn(overrides, commandId) && conflicts.length === 0) return overrides;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  clearConflictingOverrides(next, conflicts);
  delete next[commandId];
  return Object.freeze(next);
}

export function resetAllShortcuts(
  overrides: ShortcutOverrides,
  catalog?: readonly ShortcutCommandDescriptor[],
): ShortcutOverrides {
  if (catalog === undefined) return EMPTY_OVERRIDES;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  for (const command of catalog) delete next[command.id];
  return Object.freeze(next);
}

export function hasShortcutCustomizations(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
): boolean {
  return resolveShortcutEntries(catalog, overrides).some((entry) => entry.isCustomized);
}
