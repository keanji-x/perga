import { describe, expect, it } from 'vitest';
import {
  applyBinding, bindingsConflict, defaultBindingOf, EMPTY_OVERRIDES, findConflicts, formatBindingAria, formatBindingDisplay,
  matchesBinding, mayBeShortcutEvent, normalizeKeyboardEvent, overridesEqual, parseKeyChord, parseShortcutOverrides,
  resetCommand, resolveShortcutEntries, serializeKeyChord, serializeShortcutOverrides,
  unbindCommand, validateCustomChord, type KeyChord, type ShortcutCommandDescriptor,
} from './shortcuts.js';

const ctrlK: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: 'K' };
const metaK: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: 'K' };
const ctrlShiftK: KeyChord = { ctrl: true, alt: false, shift: true, meta: false, key: 'K' };
const catalog: readonly ShortcutCommandDescriptor[] = [
  { id: 'search.open', label: 'Search conversations', category: 'Navigation', defaultKey: 'K' },
  { id: 'files.quickOpen', label: 'Open a file', category: 'Navigation', defaultKey: 'P' },
  { id: 'track.toggleReport', label: 'Toggle report', category: 'View', defaultKey: '/', allowShiftForDefault: true },
  { id: 'report.recent', label: 'Open recent report', category: 'Reports' },
];
const ev = (key: string, extra: Partial<{ code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; getModifierState: (k: string) => boolean }> = {}) =>
  ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...extra });

describe('key chord parsing, fast-path, normalization, and validation', () => {
  it('filters unmodified keys and round-trips canonical chords', () => {
    expect(mayBeShortcutEvent(ev('a'))).toBe(false);
    expect(mayBeShortcutEvent(ev('F2'))).toBe(true);
    expect(mayBeShortcutEvent(ev('k', { ctrlKey: true }))).toBe(true);
    expect(serializeKeyChord({ ctrl: true, alt: true, shift: true, meta: true, key: 'P' })).toBe('Control+Alt+Shift+Meta+P');
    expect(parseKeyChord('cmd+shift+p')).toEqual({ ctrl: false, alt: false, shift: true, meta: true, key: 'P' });
    expect(parseKeyChord('ctrl+option+/')).toEqual({ ctrl: true, alt: true, shift: false, meta: false, key: '/' });
    expect(parseKeyChord('alt+f2')).toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'F2' });
    expect(serializeKeyChord(parseKeyChord('Control+Plus')!)).toBe('Control+Plus');
    for (const bad of ['', '   ', 'Control+', '+K', 'Control+Control+K', 'Ctrl+Control+K', 'Unknown+K', 'Control', 'Shift', 'Meta']) {
      expect(parseKeyChord(bad)).toBeNull();
    }
  });

  it('normalizes keyboard events including AltGraph, macOS Option, non-QWERTY, and Shift+Digit', () => {
    for (const key of ['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'Dead', 'Unidentified', 'Process']) {
      expect(normalizeKeyboardEvent(ev(key, { ctrlKey: true }))).toBeNull();
    }
    expect(normalizeKeyboardEvent(ev('@', { code: 'KeyQ', ctrlKey: true, altKey: true, getModifierState: (m) => m === 'AltGraph' }))).toBeNull();
    expect(normalizeKeyboardEvent(ev('k', { code: 'KeyK', ctrlKey: true }))).toEqual(ctrlK);
    expect(normalizeKeyboardEvent(ev(' ', { code: 'Space', ctrlKey: true }))?.key).toBe('Space');
    expect(normalizeKeyboardEvent(ev('+', { code: 'Equal', ctrlKey: true, shiftKey: true }))?.key).toBe('Plus');
    expect(normalizeKeyboardEvent(ev('f8', { code: 'F8' }))?.key).toBe('F8');
    expect(normalizeKeyboardEvent(ev('ArrowUp', { altKey: true }))?.key).toBe('ArrowUp');
    // macOS Option+Letter/Digit/Punctuation/Dead vs non-QWERTY Alt+Letter
    expect(normalizeKeyboardEvent(ev('˚', { code: 'KeyK', altKey: true }))?.key).toBe('K');
    expect(normalizeKeyboardEvent(ev('¡', { code: 'Digit1', altKey: true }))?.key).toBe('1');
    expect(normalizeKeyboardEvent(ev('÷', { code: 'Slash', altKey: true }))?.key).toBe('/');
    expect(normalizeKeyboardEvent(ev('\u00a0', { code: 'Space', altKey: true }))?.key).toBe('Space');
    expect(normalizeKeyboardEvent(ev('Dead', { code: 'KeyE', altKey: true }))?.key).toBe('E');
    expect(normalizeKeyboardEvent(ev('a', { code: 'KeyQ', altKey: true }))?.key).toBe('A');
    // Shift+Digit normalizes US '!' -> '1' while keeping non-US Shift+7 -> '/'
    expect(normalizeKeyboardEvent(ev('!', { code: 'Digit1', ctrlKey: true, shiftKey: true }))?.key).toBe('1');
    expect(normalizeKeyboardEvent(ev('/', { code: 'Digit7', ctrlKey: true, shiftKey: true }))?.key).toBe('/');
    expect(normalizeKeyboardEvent(ev('t', { code: 'KeyK', ctrlKey: true }))?.key).toBe('T');
  });

  it('validates custom chords', () => {
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'Escape' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: true, alt: false, shift: false, meta: false, key: 'Escape' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'K' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: false, alt: false, shift: true, meta: false, key: 'K' }).ok).toBe(false);
    expect(validateCustomChord(ctrlK)).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'F2' })).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: false, shift: true, meta: false, key: 'F12' })).toEqual({ ok: true });
  });
});

describe('matching, formatting, conflicts, mutations, and persistence', () => {
  it('matches default/custom/unbound bindings and formats display and ARIA', () => {
    const defK = defaultBindingOf(catalog[0]);
    const defSlash = defaultBindingOf(catalog[2]);
    expect(matchesBinding(ctrlK, defK)).toBe(true);
    expect(matchesBinding(metaK, defK)).toBe(true);
    expect(matchesBinding({ ...ctrlK, meta: true }, defK)).toBe(true);
    expect(matchesBinding(ctrlShiftK, defK)).toBe(false);
    expect(matchesBinding({ ctrl: true, alt: false, shift: true, meta: false, key: '/' }, defSlash)).toBe(true);
    expect(matchesBinding({ ctrl: true, alt: false, shift: true, meta: false, key: '?' }, defSlash)).toBe(false);
    expect(matchesBinding(metaK, { kind: 'custom', chord: ctrlK })).toBe(false);
    expect(matchesBinding(ctrlK, null)).toBe(false);
    expect([formatBindingDisplay(defK, 'apple'), formatBindingDisplay(defK, 'other'), formatBindingAria(defK)]).toEqual(['⌘K', 'Ctrl+K', 'Control+K Meta+K']);
    expect([formatBindingDisplay({ kind: 'custom', chord: ctrlShiftK }, 'apple'), formatBindingDisplay({ kind: 'custom', chord: ctrlShiftK }, 'other'), formatBindingAria({ kind: 'custom', chord: ctrlShiftK })]).toEqual(['⌃⇧K', 'Ctrl+Shift+K', 'Control+Shift+K']);
    expect([formatBindingDisplay(null, 'apple'), formatBindingAria(null)]).toEqual([null, undefined]);
  });

  it('detects conflicts, handles Replace/Reset/Unbind, and restores default on re-recording either half', () => {
    expect(bindingsConflict(defaultBindingOf(catalog[0]), { kind: 'custom', chord: metaK })).toBe(true);
    expect(findConflicts(catalog, {}, 'search.open', { kind: 'custom', chord: { ctrl: true, alt: false, shift: true, meta: false, key: '/' } }).map((e) => e.command.id)).toEqual(['track.toggleReport']);
    const replaced = applyBinding(catalog, {}, 'files.quickOpen', metaK, true);
    expect(replaced).toEqual({ 'search.open': null, 'files.quickOpen': metaK });
    expect(findConflicts(catalog, replaced, 'search.open', defaultBindingOf(catalog[0])).map((e) => e.command.id)).toEqual(['files.quickOpen']);
    const restored = applyBinding(catalog, replaced, 'search.open', ctrlK, true);
    expect(restored).toEqual({ 'files.quickOpen': null });
    expect(resolveShortcutEntries(catalog, restored)[0].isCustomized).toBe(false);
    expect(resetCommand(catalog, { 'search.open': null, 'files.quickOpen': ctrlK }, 'search.open', true)).toEqual({ 'files.quickOpen': null });
    expect(applyBinding(catalog, { 'track.toggleReport': null }, 'track.toggleReport', { ctrl: true, alt: false, shift: true, meta: false, key: '/' })).toEqual({});
    expect(unbindCommand(catalog, {}, 'report.recent')).toEqual({});
    expect(EMPTY_OVERRIDES).toEqual({});
  });

  it('preserves a saved custom shortcut when a release adds a conflicting default', () => {
    const newCommand = { id: 'new.command', label: 'New command', category: 'View', defaultKey: 'Y' };
    const expandedCatalog = [...catalog, newCommand];
    const saved = '{"version":1,"bindings":{"search.open":"Control+Y"}}';
    const overrides = parseShortcutOverrides(saved, expandedCatalog);
    const entries = resolveShortcutEntries(expandedCatalog, overrides);

    expect(entries[0].binding).toEqual({ kind: 'custom', chord: { ...ctrlK, key: 'Y' } });
    expect(entries.at(-1)).toMatchObject({ binding: null, isCustomized: false });
    expect(serializeShortcutOverrides(overrides)).toBe(saved);

    const released = resetCommand(expandedCatalog, overrides, 'search.open');
    expect(resolveShortcutEntries(expandedCatalog, released).at(-1)?.binding).toEqual(defaultBindingOf(newCommand));
  });

  it('persists fail-closed JSON, drops unknown IDs and invalid chords, and checks structural equality', () => {
    const saved = serializeShortcutOverrides({ 'search.open': ctrlShiftK, 'files.quickOpen': null });
    expect(parseShortcutOverrides(saved, catalog)).toEqual({ 'search.open': ctrlShiftK, 'files.quickOpen': null });
    expect(overridesEqual({ 'search.open': ctrlShiftK }, { 'search.open': { ...ctrlShiftK } })).toBe(true);
    expect(overridesEqual({ 'search.open': ctrlShiftK }, { 'search.open': null })).toBe(false);
    expect(parseShortcutOverrides('{bad', catalog)).toEqual({});
    expect(parseShortcutOverrides(JSON.stringify({ version: 2, bindings: {} }), catalog)).toEqual({});
    const mixed = JSON.stringify({ version: 1, bindings: { 'search.open': 'Control+Shift+K', 'files.quickOpen': 'Escape', 'track.toggleReport': 'K', 'unknown.cmd': 'Alt+R', 'report.recent': null } });
    expect(parseShortcutOverrides(mixed, catalog)).toEqual({ 'search.open': ctrlShiftK });
  });
});
