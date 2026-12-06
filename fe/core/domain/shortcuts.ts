import { z } from 'zod';

export type ShortcutPlatform = 'apple' | 'other';
export type ShortcutScope = 'global' | 'track';

export type KeyChord = Readonly<{
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}>;

export type ShortcutCommandDescriptor = Readonly<{
  id: string;
  label: string;
  description?: string;
  category: string;
  scope: ShortcutScope;
  defaultBindings: readonly KeyChord[];
  /**
   * When true, uncustomized default bindings also accept Shift if the resulting
   * key still matches (e.g. non-US keyboards that require Shift to produce `/`).
   */
  allowShiftForDefault?: boolean;
}>;

export type ShortcutOverrides = Readonly<Record<string, readonly KeyChord[]>>;

export type ResolvedShortcutEntry = Readonly<{
  command: ShortcutCommandDescriptor;
  effectiveBindings: readonly KeyChord[];
  isCustomized: boolean;
}>;

export type ChordValidationResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: string }>;

export type KeyboardEventChordInput = Readonly<{
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  altGraph?: boolean;
}>;

const IGNORED_MODIFIER_OR_SYSTEM_KEYS: Readonly<Record<string, true>> = Object.freeze({
  Control: true,
  Shift: true,
  Alt: true,
  Meta: true,
  OS: true,
  AltGraph: true,
  Unidentified: true,
  Process: true,
});

const CODE_PUNCTUATION_FALLBACK: Readonly<Record<string, string>> = Object.freeze({
  Slash: '/',
  Period: '.',
  Comma: ',',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Minus: '-',
  Equal: '=',
  Backquote: '`',
});

const NAMED_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ' ': 'Space',
  space: 'Space',
  spacebar: 'Space',
  esc: 'Escape',
  escape: 'Escape',
  return: 'Enter',
  enter: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  del: 'Delete',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  plus: 'Plus',
  '+': 'Plus',
});

const APPLE_KEY_DISPLAY: Readonly<Record<string, string>> = Object.freeze({
  Space: 'Space',
  Escape: 'Esc',
  Enter: '↵',
  Tab: '⇥',
  Backspace: '⌫',
  Delete: '⌦',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Home: '↖',
  End: '↘',
  PageUp: '⇞',
  PageDown: '⇟',
  Plus: '+',
});

const OTHER_KEY_DISPLAY: Readonly<Record<string, string>> = Object.freeze({
  Space: 'Space',
  Escape: 'Esc',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Del',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Plus: '+',
});

function isForbiddenRecordKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

const EMPTY_OVERRIDES: ShortcutOverrides = Object.freeze({});
const EMPTY_CHORDS: readonly KeyChord[] = Object.freeze([]);

const shortcutStorageEnvelopeSchema = z.object({
  version: z.literal(1),
  bindings: z.record(z.string(), z.unknown()),
});

function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1[0-2])$/.test(key);
}

function isPrintableAsciiChar(value: string): boolean {
  if (value.length !== 1) return false;
  const codePoint = value.charCodeAt(0);
  return codePoint >= 0x21 && codePoint <= 0x7e;
}

function deriveKeyFromCode(code: string): string | null {
  const letterCode = /^Key([A-Z])$/.exec(code);
  if (letterCode !== null) return letterCode[1];
  const digitCode = /^Digit([0-9])$/.exec(code);
  if (digitCode !== null) return digitCode[1];
  if (Object.hasOwn(CODE_PUNCTUATION_FALLBACK, code)) {
    return CODE_PUNCTUATION_FALLBACK[code];
  }
  return null;
}

function normalizeKeyToken(raw: string): string | null {
  if (raw.length === 0) return null;
  if (Object.hasOwn(IGNORED_MODIFIER_OR_SYSTEM_KEYS, raw) || raw === 'Dead') return null;
  const lower = raw.toLowerCase();
  if (
    lower === 'control' || lower === 'ctrl' || lower === 'shift' || lower === 'alt'
    || lower === 'option' || lower === 'meta' || lower === 'cmd' || lower === 'command'
    || lower === 'os' || lower === 'altgraph' || lower === 'dead' || lower === 'unidentified'
    || lower === 'process'
  ) {
    return null;
  }

  if (Object.hasOwn(NAMED_KEY_ALIASES, lower)) {
    return NAMED_KEY_ALIASES[lower];
  }

  const fnMatch = /^f([1-9]|1[0-2])$/i.exec(raw);
  if (fnMatch !== null) {
    return `F${fnMatch[1]}`;
  }

  if (/^[a-z]$/i.test(raw)) {
    return raw.toUpperCase();
  }

  if (/^[0-9]$/.test(raw)) {
    return raw;
  }

  // Single printable ASCII punctuation character ('+' already mapped to 'Plus' above).
  if (isPrintableAsciiChar(raw)) {
    return raw;
  }

  return null;
}

export function normalizeKeyboardEventChord(event: KeyboardEventChordInput): KeyChord | null {
  // Never hijack Windows/European AltGr text entry (Ctrl+Alt typing '@', '€', '~', etc.).
  if (event.altGraph === true) return null;
  if (event.key.length === 0 || Object.hasOwn(IGNORED_MODIFIER_OR_SYSTEM_KEYS, event.key)) {
    return null;
  }
  if (event.key === 'Dead' && !event.altKey) {
    return null;
  }

  const code = event.code ?? '';
  let resolvedKey: string | null = null;

  if (event.altKey) {
    // Prefer event.key when it is already an ASCII letter or digit so non-QWERTY layouts
    // (AZERTY/Dvorak) keep their logical key (e.g. Alt+A stays Alt+A, not Alt+Q).
    if (/^[a-z0-9]$/i.test(event.key)) {
      resolvedKey = event.key.toUpperCase();
    } else if (event.key === 'Dead' || !isPrintableAsciiChar(event.key)) {
      // On macOS, Option+Letter/Digit/Punctuation emits composed symbols or 'Dead'
      // (e.g. Option+K -> '˚', Option+E -> 'Dead', Option+/ -> '÷').
      resolvedKey = deriveKeyFromCode(code);
    }
  }

  // With Shift+Digit, browsers report shifted symbols (e.g. '!' for Shift+1).
  // Keep '/' as '/' so non-US layouts where Shift+7 produces '/' still match Ctrl+/.
  if (resolvedKey === null && event.shiftKey && event.key !== '/') {
    const digitCode = /^Digit([0-9])$/.exec(code);
    if (digitCode !== null) {
      resolvedKey = digitCode[1];
    }
  }

  if (resolvedKey === null) {
    resolvedKey = normalizeKeyToken(event.key);
  }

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
  const parts: string[] = [];
  if (chord.ctrl) parts.push('Control');
  if (chord.alt) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  if (chord.meta) parts.push('Meta');
  parts.push(chord.key);
  return parts.join('+');
}

export function parseKeyChord(raw: string): KeyChord | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const segments = trimmed.split('+');
  if (segments.some((segment) => segment.length === 0)) return null;

  const keySegment = segments.at(-1);
  if (keySegment === undefined) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;

  for (let index = 0; index < segments.length - 1; index += 1) {
    const token = segments[index].toLowerCase();
    if (token === 'control' || token === 'ctrl') {
      if (ctrl) return null;
      ctrl = true;
    } else if (token === 'alt' || token === 'option') {
      if (alt) return null;
      alt = true;
    } else if (token === 'shift') {
      if (shift) return null;
      shift = true;
    } else if (token === 'meta' || token === 'cmd' || token === 'command') {
      if (meta) return null;
      meta = true;
    } else {
      return null;
    }
  }

  const key = normalizeKeyToken(keySegment);
  if (key === null) return null;

  return Object.freeze({ ctrl, alt, shift, meta, key });
}

export function keyChordEquals(a: KeyChord, b: KeyChord): boolean {
  return a.ctrl === b.ctrl
    && a.alt === b.alt
    && a.shift === b.shift
    && a.meta === b.meta
    && a.key === b.key;
}

function bindingListsEqual(a: readonly KeyChord[], b: readonly KeyChord[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!keyChordEquals(a[index], b[index])) return false;
  }
  return true;
}

export function validateCustomChord(chord: KeyChord): ChordValidationResult {
  if (chord.key === 'Escape') {
    return Object.freeze({ ok: false, reason: 'Escape is reserved for canceling and closing dialogs.' });
  }
  if (isFunctionKey(chord.key)) {
    return Object.freeze({ ok: true });
  }
  if (!chord.ctrl && !chord.meta && !chord.alt) {
    return Object.freeze({
      ok: false,
      reason: 'Include Ctrl, Alt, or Cmd/Meta, or use a function key (F1–F12).',
    });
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
    if (commandId.length === 0 || isForbiddenRecordKey(commandId)) continue;
    if (!Array.isArray(candidate)) continue;
    if (candidate.length === 0) {
      result[commandId] = EMPTY_CHORDS;
      continue;
    }
    const chords: KeyChord[] = [];
    for (const item of candidate) {
      if (typeof item !== 'string') continue;
      const parsed = parseKeyChord(item);
      if (parsed === null || !validateCustomChord(parsed).ok) continue;
      if (!chords.some((existing) => keyChordEquals(existing, parsed))) {
        chords.push(parsed);
      }
    }
    // Only keep non-empty overrides if at least one valid chord parsed cleanly;
    // otherwise ignore the corrupt entry so the command falls back to default.
    if (chords.length > 0) {
      result[commandId] = Object.freeze(chords);
    }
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
      return Object.freeze({
        command,
        effectiveBindings,
        isCustomized,
      });
    }),
  );
}

export type MatchEffectiveBindingsOptions = Readonly<{
  allowShift?: boolean;
}>;

export function matchesEffectiveBindings(
  chord: KeyChord,
  bindings: readonly KeyChord[],
  options: MatchEffectiveBindingsOptions = {},
): boolean {
  const matchesSingle = (candidate: KeyChord): boolean => {
    for (const binding of bindings) {
      if (keyChordEquals(candidate, binding)) return true;
    }
    // Preserve dual-modifier compatibility: when both Control+<k> and Meta+<k>
    // (with matching alt/shift) are active for a command, also match Control+Meta+<k>.
    if (candidate.ctrl && candidate.meta) {
      const ctrlOnly: KeyChord = { ctrl: true, alt: candidate.alt, shift: candidate.shift, meta: false, key: candidate.key };
      const metaOnly: KeyChord = { ctrl: false, alt: candidate.alt, shift: candidate.shift, meta: true, key: candidate.key };
      const hasCtrl = bindings.some((binding) => keyChordEquals(binding, ctrlOnly));
      const hasMeta = bindings.some((binding) => keyChordEquals(binding, metaOnly));
      if (hasCtrl && hasMeta) return true;
    }
    return false;
  };

  if (matchesSingle(chord)) return true;
  if (options.allowShift === true && chord.shift) {
    return matchesSingle({ ...chord, shift: false });
  }
  return false;
}

export function matchesCommandEntry(chord: KeyChord, entry: ResolvedShortcutEntry): boolean {
  const allowShift = !entry.isCustomized && entry.command.allowShiftForDefault === true;
  return matchesEffectiveBindings(chord, entry.effectiveBindings, { allowShift });
}

export function formatChordForDisplay(chord: KeyChord, platform: ShortcutPlatform): string {
  if (platform === 'apple') {
    const keyLabel = Object.hasOwn(APPLE_KEY_DISPLAY, chord.key) ? APPLE_KEY_DISPLAY[chord.key] : chord.key;
    let prefix = '';
    if (chord.ctrl) prefix += '⌃';
    if (chord.alt) prefix += '⌥';
    if (chord.shift) prefix += '⇧';
    if (chord.meta) prefix += '⌘';
    return `${prefix}${keyLabel}`;
  }
  const keyLabel = Object.hasOwn(OTHER_KEY_DISPLAY, chord.key) ? OTHER_KEY_DISPLAY[chord.key] : chord.key;
  const parts: string[] = [];
  if (chord.ctrl) parts.push('Ctrl');
  if (chord.alt) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  if (chord.meta) parts.push('Meta');
  parts.push(keyLabel);
  return parts.join('+');
}

export function formatBindingsDisplay(bindings: readonly KeyChord[], platform: ShortcutPlatform): string | null {
  if (bindings.length === 0) return null;
  if (bindings.length >= 2) {
    const ctrlBinding = bindings.find((binding) => binding.ctrl && !binding.meta);
    const metaBinding = bindings.find((binding) => binding.meta && !binding.ctrl);
    if (
      ctrlBinding !== undefined
      && metaBinding !== undefined
      && ctrlBinding.key === metaBinding.key
      && ctrlBinding.alt === metaBinding.alt
      && ctrlBinding.shift === metaBinding.shift
    ) {
      return formatChordForDisplay(platform === 'apple' ? metaBinding : ctrlBinding, platform);
    }
  }
  return formatChordForDisplay(bindings[0], platform);
}

export function formatBindingsForAria(bindings: readonly KeyChord[]): string | undefined {
  if (bindings.length === 0) return undefined;
  return bindings.map(serializeKeyChord).join(' ');
}

export function findShortcutConflicts(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  targetCommandId: string,
  candidateChord: KeyChord,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((command) => command.id === targetCommandId);
  if (target === undefined) return Object.freeze([]);
  const resolved = resolveShortcutEntries(catalog, overrides);
  return Object.freeze(
    resolved.filter((entry) =>
      entry.command.id !== targetCommandId
      && scopesOverlap(target.scope, entry.command.scope)
      && matchesCommandEntry(candidateChord, entry)),
  );
}

export function findShortcutResetConflicts(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  targetCommandId: string,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((command) => command.id === targetCommandId);
  if (target === undefined || target.defaultBindings.length === 0) return Object.freeze([]);
  const resolved = resolveShortcutEntries(catalog, overrides);
  const targetDefaultEntry: ResolvedShortcutEntry = {
    command: target,
    effectiveBindings: target.defaultBindings,
    isCustomized: false,
  };
  return Object.freeze(
    resolved.filter((entry) =>
      entry.command.id !== targetCommandId
      && scopesOverlap(target.scope, entry.command.scope)
      && (
        target.defaultBindings.some((chord) => matchesCommandEntry(chord, entry))
        || entry.effectiveBindings.some((chord) => matchesCommandEntry(chord, targetDefaultEntry))
      )),
  );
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
    const conflicts = findShortcutConflicts(catalog, overrides, commandId, chord);
    for (const conflict of conflicts) {
      if (conflict.command.defaultBindings.length === 0) {
        delete next[conflict.command.id];
      } else {
        next[conflict.command.id] = EMPTY_CHORDS;
      }
    }
  }
  const command = catalog.find((item) => item.id === commandId);
  const nextBindings = Object.freeze([chord]);
  if (command !== undefined && bindingListsEqual(nextBindings, command.defaultBindings)) {
    delete next[commandId];
  } else {
    next[commandId] = nextBindings;
  }
  return Object.freeze(next);
}

export function unbindShortcut(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
  commandId: string,
): ShortcutOverrides {
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  const command = catalog.find((item) => item.id === commandId);
  if (command !== undefined && command.defaultBindings.length === 0) {
    delete next[commandId];
  } else {
    next[commandId] = EMPTY_CHORDS;
  }
  return Object.freeze(next);
}

export function resetShortcut(
  overrides: ShortcutOverrides,
  commandId: string,
  options: Readonly<{ catalog?: readonly ShortcutCommandDescriptor[]; replaceConflicts?: boolean }> = {},
): ShortcutOverrides {
  const conflicts = options.replaceConflicts === true && options.catalog !== undefined
    ? findShortcutResetConflicts(options.catalog, overrides, commandId)
    : [];
  if (!Object.hasOwn(overrides, commandId) && conflicts.length === 0) return overrides;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  for (const conflict of conflicts) {
    if (conflict.command.defaultBindings.length === 0) {
      delete next[conflict.command.id];
    } else {
      next[conflict.command.id] = EMPTY_CHORDS;
    }
  }
  delete next[commandId];
  return Object.freeze(next);
}

export function resetAllShortcuts(
  overrides: ShortcutOverrides,
  catalog?: readonly ShortcutCommandDescriptor[],
): ShortcutOverrides {
  if (catalog === undefined) return EMPTY_OVERRIDES;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  for (const command of catalog) {
    delete next[command.id];
  }
  return Object.freeze(next);
}

export function hasShortcutCustomizations(
  catalog: readonly ShortcutCommandDescriptor[],
  overrides: ShortcutOverrides,
): boolean {
  return resolveShortcutEntries(catalog, overrides).some((entry) => entry.isCustomized);
}
