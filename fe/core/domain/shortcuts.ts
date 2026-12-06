import {
  formatForAria, formatForDisplay, formatHotkey, hasNonModifierKey,
  isModifierKey, normalizeKeyName, parseHotkey, PUNCTUATION_CODE_MAP, validateHotkey,
} from '@tanstack/hotkeys';
import { z } from 'zod';

export type ShortcutPlatform = 'apple' | 'other';
export type ShortcutScope = 'global' | 'track';
export type KeyChord = Readonly<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean; key: string }>;
export type ShortcutOverrides = Readonly<Record<string, readonly KeyChord[]>>;
export type ChordValidationResult = Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;
export type MatchEffectiveBindingsOptions = Readonly<{ allowShift?: boolean }>;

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
type ShortcutCatalog = readonly ShortcutCommandDescriptor[];

export type ResolvedShortcutEntry = Readonly<{
  command: ShortcutCommandDescriptor;
  effectiveBindings: readonly KeyChord[];
  isCustomized: boolean;
}>;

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

const SYSTEM_KEY_RE = /^(dead|unidentified|process|altgraph)$/i;
const FUNCTION_KEY_RE = /^f([1-9]|1[0-2])$/i;
const NAMED_OR_FN_KEY_RE = /^(?:F(?:[1-9]|1[0-2])|[A-Z][a-z][A-Za-z\d]*)$/;
const EMPTY_OVERRIDES: ShortcutOverrides = Object.freeze({});
const EMPTY_CHORDS: readonly KeyChord[] = Object.freeze([]);
const EMPTY_ENTRIES: readonly ResolvedShortcutEntry[] = Object.freeze([]);
const storageEnvelopeSchema = z.object({ version: z.literal(1), bindings: z.record(z.string(), z.unknown()) });

const isValidCommandId = (id: string): boolean =>
  id.length > 0 && id !== '__proto__' && id !== 'constructor' && id !== 'prototype';
const isPrintableAscii = (value: string): boolean =>
  value.length === 1 && value.charCodeAt(0) >= 0x21 && value.charCodeAt(0) <= 0x7e;
const toRawChord = (c: KeyChord) => ({ key: c.key, ctrl: c.ctrl, alt: c.alt, shift: c.shift, meta: c.meta });

function deriveKeyFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return Object.hasOwn(PUNCTUATION_CODE_MAP, code) ? PUNCTUATION_CODE_MAP[code] : null;
}

function canonicalizeKey(raw: string): string | null {
  const fn = FUNCTION_KEY_RE.exec(raw);
  if (fn !== null) return `F${fn[1]}`;
  const normalized = raw === '+' ? 'Plus' : normalizeKeyName(raw);
  if (normalized.length === 0 || SYSTEM_KEY_RE.test(normalized) || isModifierKey(normalized)) return null;
  return isPrintableAscii(normalized) || NAMED_OR_FN_KEY_RE.test(normalized) ? normalized : null;
}

export function normalizeKeyboardEvent(event: KeyboardEventChordInput): KeyChord | null {
  // Never hijack Windows/European AltGr text entry (Ctrl+Alt typing '@', '€', '~', etc.).
  const isAltGraph = event.altGraph ?? (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'));
  if (isAltGraph || event.key.length === 0 || isModifierKey(event.key)) return null;

  const isDead = event.key.toLowerCase() === 'dead';
  if (isDead ? !event.altKey : SYSTEM_KEY_RE.test(event.key)) return null;

  const code = event.code ?? '';
  let resolvedKey: string | null = null;
  if (event.altKey) {
    // Keep logical ASCII letters/digits on non-QWERTY layouts; fall back to physical code for macOS Option+composed/Dead.
    if (/^[a-z0-9]$/i.test(event.key)) resolvedKey = event.key.toUpperCase();
    else if (isDead || !isPrintableAscii(event.key)) resolvedKey = deriveKeyFromCode(code);
  }
  // Normalize Shift+Digit ('!' -> '1') while keeping '/' so non-US Shift+7 -> '/' still matches Ctrl+/.
  if (resolvedKey === null && event.shiftKey && event.key !== '/' && /^Digit[0-9]$/.test(code)) {
    resolvedKey = code.slice(5);
  }

  const key = canonicalizeKey(resolvedKey ?? event.key);
  return key === null ? null : Object.freeze({
    ctrl: Boolean(event.ctrlKey), alt: Boolean(event.altKey), shift: Boolean(event.shiftKey), meta: Boolean(event.metaKey), key,
  });
}

export const serializeKeyChord = (chord: KeyChord): string => formatHotkey(parseHotkey(toRawChord(chord), 'linux'));

export function parseKeyChord(raw: string): KeyChord | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !validateHotkey(trimmed).valid) return null;
  const parsed = parseHotkey(trimmed, 'linux');
  if (parsed.code !== undefined || !hasNonModifierKey(parsed)) return null;
  const modCount = trimmed === '+' ? 0 : trimmed.replace(/\+\+$/, '+Plus').split('+').length - 1;
  if (modCount !== parsed.modifiers.length) return null;
  const key = canonicalizeKey(parsed.key);
  return key === null ? null : Object.freeze({ ctrl: parsed.ctrl, alt: parsed.alt, shift: parsed.shift, meta: parsed.meta, key });
}

export const keyChordEquals = (a: KeyChord, b: KeyChord): boolean =>
  a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta && a.key === b.key;

function findDualModifierPair(bindings: readonly KeyChord[]): Readonly<{ ctrl: KeyChord; meta: KeyChord }> | null {
  if (bindings.length !== 2) return null;
  const ctrl = bindings.find((b) => b.ctrl && !b.meta);
  const meta = bindings.find((b) => b.meta && !b.ctrl);
  return ctrl !== undefined && meta !== undefined && ctrl.key === meta.key && ctrl.alt === meta.alt && ctrl.shift === meta.shift
    ? { ctrl, meta } : null;
}

export function isDefaultRestoreChord(command: ShortcutCommandDescriptor | undefined, chord: KeyChord): boolean {
  if (command === undefined) return false;
  if (command.defaultBindings.length === 1) return keyChordEquals(chord, command.defaultBindings[0]);
  return findDualModifierPair(command.defaultBindings) !== null
    && command.defaultBindings.some((binding) => keyChordEquals(binding, chord));
}

export function validateCustomChord(chord: KeyChord): ChordValidationResult {
  if (chord.key === 'Escape') return Object.freeze({ ok: false, reason: 'Escape is reserved for canceling and closing dialogs.' });
  if (/^F([1-9]|1[0-2])$/.test(chord.key) || chord.ctrl || chord.meta || chord.alt) return Object.freeze({ ok: true });
  return Object.freeze({ ok: false, reason: 'Include Ctrl, Alt, or Cmd/Meta, or use a function key (F1–F12).' });
}

export const scopesOverlap = (a: ShortcutScope, b: ShortcutScope): boolean => a === 'global' || b === 'global' || a === b;

export function parseShortcutOverrides(raw: string | null | undefined): ShortcutOverrides {
  if (typeof raw !== 'string' || raw.trim().length === 0) return EMPTY_OVERRIDES;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return EMPTY_OVERRIDES; }
  const envelope = storageEnvelopeSchema.safeParse(decoded);
  if (!envelope.success) return EMPTY_OVERRIDES;

  const result: Record<string, readonly KeyChord[]> = {};
  for (const [commandId, candidate] of Object.entries(envelope.data.bindings)) {
    if (!isValidCommandId(commandId) || !Array.isArray(candidate)) continue;
    if (candidate.length === 0) { result[commandId] = EMPTY_CHORDS; continue; }
    const chords: KeyChord[] = [];
    for (const item of candidate) {
      if (typeof item !== 'string') continue;
      const parsed = parseKeyChord(item);
      if (parsed !== null && validateCustomChord(parsed).ok && !chords.some((existing) => keyChordEquals(existing, parsed))) {
        chords.push(parsed);
      }
    }
    if (chords.length > 0) result[commandId] = Object.freeze(chords);
  }
  return Object.freeze(result);
}

export function serializeShortcutOverrides(overrides: ShortcutOverrides): string {
  const bindings: Record<string, string[]> = {};
  for (const [commandId, chords] of Object.entries(overrides)) {
    if (isValidCommandId(commandId)) bindings[commandId] = chords.map(serializeKeyChord);
  }
  return JSON.stringify({ version: 1, bindings });
}

export function resolveShortcutEntries(catalog: ShortcutCatalog, overrides: ShortcutOverrides): readonly ResolvedShortcutEntry[] {
  return Object.freeze(catalog.map((command) => {
    const hasOverride = Object.hasOwn(overrides, command.id);
    const effectiveBindings = hasOverride ? overrides[command.id] : command.defaultBindings;
    const isCustomized = hasOverride && !(
      effectiveBindings.length === command.defaultBindings.length
      && effectiveBindings.every((chord, index) => keyChordEquals(chord, command.defaultBindings[index]))
    );
    return Object.freeze({ command, effectiveBindings, isCustomized });
  }));
}

export function matchesEffectiveBindings(
  chord: KeyChord, bindings: readonly KeyChord[], options: MatchEffectiveBindingsOptions = {},
): boolean {
  // Preserve dual-modifier compatibility: when both Control+<k> and Meta+<k> are active, match Control+Meta+<k>.
  const matchesSingle = (c: KeyChord): boolean =>
    bindings.some((b) => keyChordEquals(c, b))
    || (c.ctrl && c.meta
      && bindings.some((b) => keyChordEquals(b, { ...c, meta: false }))
      && bindings.some((b) => keyChordEquals(b, { ...c, ctrl: false })));
  return matchesSingle(chord) || (options.allowShift === true && chord.shift && matchesSingle({ ...chord, shift: false }));
}

export const matchesCommandEntry = (chord: KeyChord, entry: ResolvedShortcutEntry): boolean =>
  matchesEffectiveBindings(chord, entry.effectiveBindings, { allowShift: !entry.isCustomized && entry.command.allowShiftForDefault === true });

export const formatChordForDisplay = (chord: KeyChord, platform: ShortcutPlatform): string =>
  formatForDisplay(toRawChord(chord), { platform: platform === 'apple' ? 'mac' : 'linux', separatorToken: platform === 'apple' ? '' : '+' });

export function formatBindingsDisplay(bindings: readonly KeyChord[], platform: ShortcutPlatform): string | null {
  if (bindings.length === 0) return null;
  const pair = findDualModifierPair(bindings);
  return formatChordForDisplay(pair !== null ? (platform === 'apple' ? pair.meta : pair.ctrl) : bindings[0], platform);
}

export const formatBindingsForAria = (bindings: readonly KeyChord[]): string | undefined =>
  bindings.map((b) => formatForAria(toRawChord(b), { platform: 'linux' })).filter((v): v is string => v !== undefined).join(' ') || undefined;

function findConflictsForBindings(
  catalog: ShortcutCatalog, overrides: ShortcutOverrides, target: ShortcutCommandDescriptor,
  candidateBindings: readonly KeyChord[], candidateIsCustomized: boolean,
): readonly ResolvedShortcutEntry[] {
  if (candidateBindings.length === 0) return EMPTY_ENTRIES;
  const candidateEntry: ResolvedShortcutEntry = { command: target, effectiveBindings: candidateBindings, isCustomized: candidateIsCustomized };
  return Object.freeze(resolveShortcutEntries(catalog, overrides).filter((entry) =>
    entry.command.id !== target.id && scopesOverlap(target.scope, entry.command.scope)
    && (candidateBindings.some((chord) => matchesCommandEntry(chord, entry))
      || entry.effectiveBindings.some((chord) => matchesCommandEntry(chord, candidateEntry)))));
}

export function findShortcutConflicts(
  catalog: ShortcutCatalog, overrides: ShortcutOverrides, targetCommandId: string, candidateChord: KeyChord,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((c) => c.id === targetCommandId);
  if (target === undefined) return EMPTY_ENTRIES;
  const restoringDefault = isDefaultRestoreChord(target, candidateChord);
  return findConflictsForBindings(catalog, overrides, target, restoringDefault ? target.defaultBindings : [candidateChord], !restoringDefault);
}

export function findShortcutResetConflicts(
  catalog: ShortcutCatalog, overrides: ShortcutOverrides, targetCommandId: string,
): readonly ResolvedShortcutEntry[] {
  const target = catalog.find((c) => c.id === targetCommandId);
  return target === undefined ? EMPTY_ENTRIES : findConflictsForBindings(catalog, overrides, target, target.defaultBindings, false);
}

function unbindInMap(next: Record<string, readonly KeyChord[]>, commandId: string, command: ShortcutCommandDescriptor | undefined): void {
  if (command !== undefined && command.defaultBindings.length === 0) delete next[commandId];
  else next[commandId] = EMPTY_CHORDS;
}

export function applyShortcutBinding(
  catalog: ShortcutCatalog, overrides: ShortcutOverrides, commandId: string, chord: KeyChord,
  options: Readonly<{ replaceConflicts?: boolean }> = {},
): ShortcutOverrides {
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  if (options.replaceConflicts) {
    for (const { command } of findShortcutConflicts(catalog, overrides, commandId, chord)) unbindInMap(next, command.id, command);
  }
  if (isDefaultRestoreChord(catalog.find((item) => item.id === commandId), chord)) delete next[commandId];
  else next[commandId] = Object.freeze([chord]);
  return Object.freeze(next);
}

export function unbindShortcut(catalog: ShortcutCatalog, overrides: ShortcutOverrides, commandId: string): ShortcutOverrides {
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  unbindInMap(next, commandId, catalog.find((item) => item.id === commandId));
  return Object.freeze(next);
}

export function resetShortcut(
  overrides: ShortcutOverrides, commandId: string,
  options: Readonly<{ catalog?: ShortcutCatalog; replaceConflicts?: boolean }> = {},
): ShortcutOverrides {
  const conflicts = options.replaceConflicts === true && options.catalog !== undefined
    ? findShortcutResetConflicts(options.catalog, overrides, commandId) : EMPTY_ENTRIES;
  if (!Object.hasOwn(overrides, commandId) && conflicts.length === 0) return overrides;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  for (const { command } of conflicts) unbindInMap(next, command.id, command);
  delete next[commandId];
  return Object.freeze(next);
}

export function resetAllShortcuts(overrides: ShortcutOverrides, catalog?: ShortcutCatalog): ShortcutOverrides {
  if (catalog === undefined) return EMPTY_OVERRIDES;
  const next: Record<string, readonly KeyChord[]> = { ...overrides };
  for (const command of catalog) delete next[command.id];
  return Object.freeze(next);
}

export const hasShortcutCustomizations = (catalog: ShortcutCatalog, overrides: ShortcutOverrides): boolean =>
  resolveShortcutEntries(catalog, overrides).some((entry) => entry.isCustomized);
