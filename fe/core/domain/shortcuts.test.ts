import { describe, expect, it } from 'vitest';
import {
  applyShortcutBinding,
  findShortcutConflicts,
  findShortcutResetConflicts,
  formatBindingsDisplay,
  formatBindingsForAria,
  formatChordForDisplay,
  hasShortcutCustomizations,
  keyChordEquals,
  matchesCommandEntry,
  matchesEffectiveBindings,
  normalizeKeyboardEvent,
  parseKeyChord,
  parseShortcutOverrides,
  resetAllShortcuts,
  resetShortcut,
  resolveShortcutEntries,
  scopesOverlap,
  serializeKeyChord,
  serializeShortcutOverrides,
  unbindShortcut,
  validateCustomChord,
  type KeyChord,
  type ShortcutCommandDescriptor,
} from './shortcuts.js';

const ctrlK: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: 'K' };
const metaK: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: 'K' };
const ctrlP: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: 'P' };
const metaP: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: 'P' };
const ctrlSlash: KeyChord = { ctrl: true, alt: false, shift: false, meta: false, key: '/' };
const metaSlash: KeyChord = { ctrl: false, alt: false, shift: false, meta: true, key: '/' };
const ctrlShiftK: KeyChord = { ctrl: true, alt: false, shift: true, meta: false, key: 'K' };

const sampleCatalog: readonly ShortcutCommandDescriptor[] = [
  {
    id: 'search.open',
    label: 'Search conversations',
    category: 'Navigation',
    scope: 'global',
    defaultBindings: [ctrlK, metaK],
  },
  {
    id: 'files.quickOpen',
    label: 'Open a file',
    category: 'Navigation',
    scope: 'track',
    defaultBindings: [ctrlP, metaP],
  },
  {
    id: 'track.toggleReport',
    label: 'Toggle report',
    category: 'View',
    scope: 'track',
    allowShiftForDefault: true,
    defaultBindings: [ctrlSlash, metaSlash],
  },
  {
    id: 'report.recent',
    label: 'Open recent report',
    category: 'Reports',
    scope: 'track',
    defaultBindings: [],
  },
];

describe('key chord parsing and serialization', () => {
  it('round-trips canonical chords in fixed modifier order', () => {
    expect(serializeKeyChord(ctrlK)).toBe('Control+K');
    expect(serializeKeyChord({ ctrl: true, alt: true, shift: true, meta: true, key: 'P' }))
      .toBe('Control+Alt+Shift+Meta+P');
    expect(parseKeyChord('cmd+shift+p')).toEqual({ ctrl: false, alt: false, shift: true, meta: true, key: 'P' });
    expect(parseKeyChord('ctrl+option+/')).toEqual({ ctrl: true, alt: true, shift: false, meta: false, key: '/' });
    expect(parseKeyChord('alt+f2')).toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'F2' });
    expect(parseKeyChord('Control+Plus')).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: 'Plus' });
    expect(serializeKeyChord(parseKeyChord('Control+Plus')!)).toBe('Control+Plus');
  });

  it('rejects malformed, empty, duplicate-modifier, and modifier-only strings', () => {
    for (const invalid of ['', '   ', 'Control+', '+K', 'Control+Control+K', 'Unknown+K', 'Control', 'Shift', 'Meta']) {
      expect(parseKeyChord(invalid)).toBeNull();
    }
  });

  it('compares chords for exact equality', () => {
    expect(keyChordEquals(ctrlK, { ...ctrlK })).toBe(true);
    expect(keyChordEquals(ctrlK, metaK)).toBe(false);
    expect(keyChordEquals(ctrlK, ctrlShiftK)).toBe(false);
  });
});

describe('normalizeKeyboardEvent', () => {
  it('ignores bare modifier, non-Alt dead keys, and AltGraph text-entry events', () => {
    for (const key of ['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'Dead', 'Unidentified', 'Process']) {
      expect(normalizeKeyboardEvent({ key, ctrlKey: true, altKey: false, shiftKey: false, metaKey: false })).toBeNull();
    }
    expect(normalizeKeyboardEvent({
      key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false, altGraph: true,
    })).toBeNull();
    expect(normalizeKeyboardEvent({
      key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, shiftKey: false, metaKey: false,
      getModifierState: (mod) => mod === 'AltGraph',
    })).toBeNull();
  });

  it('normalizes letters, digits, function keys, navigation keys, and punctuation', () => {
    expect(normalizeKeyboardEvent({ key: 'k', code: 'KeyK', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }))
      .toEqual(ctrlK);
    expect(normalizeKeyboardEvent({ key: ' ', code: 'Space', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: 'Space' });
    expect(normalizeKeyboardEvent({ key: 'f8', code: 'F8', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: false, shift: false, meta: false, key: 'F8' });
    expect(normalizeKeyboardEvent({ key: '+', code: 'Equal', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }))
      .toEqual({ ctrl: true, alt: false, shift: true, meta: false, key: 'Plus' });
    expect(normalizeKeyboardEvent({ key: 'ArrowUp', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'ArrowUp' });
  });

  it('handles macOS Option+Letter/Digit/Punctuation/Dead while preserving non-QWERTY Alt+Letter', () => {
    // macOS Option+K -> '˚', Option+1 -> '¡', Option+/ -> '÷', Option+E -> 'Dead'
    expect(normalizeKeyboardEvent({ key: '˚', code: 'KeyK', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'K' });
    expect(normalizeKeyboardEvent({ key: '¡', code: 'Digit1', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: '1' });
    expect(normalizeKeyboardEvent({ key: '÷', code: 'Slash', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: '/' });
    expect(normalizeKeyboardEvent({ key: 'Dead', code: 'KeyE', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'E' });

    // Non-QWERTY AZERTY Alt+A (physical KeyQ emits 'a') preserves 'A'.
    expect(normalizeKeyboardEvent({ key: 'a', code: 'KeyQ', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: false, alt: true, shift: false, meta: false, key: 'A' });
  });

  it('normalizes Shift+Digit on US layouts while preserving Shift+7 -> / on non-US layouts', () => {
    expect(normalizeKeyboardEvent({ key: '!', code: 'Digit1', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }))
      .toEqual({ ctrl: true, alt: false, shift: true, meta: false, key: '1' });
    expect(normalizeKeyboardEvent({ key: '/', code: 'Digit7', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }))
      .toEqual({ ctrl: true, alt: false, shift: true, meta: false, key: '/' });
  });

  it('respects non-QWERTY event.key when Alt is not held', () => {
    expect(normalizeKeyboardEvent({ key: 't', code: 'KeyK', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }))
      .toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: 'T' });
  });
});

describe('validateCustomChord', () => {
  it('rejects Escape even with modifiers', () => {
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'Escape' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: true, alt: false, shift: false, meta: false, key: 'Escape' }).ok).toBe(false);
  });

  it('rejects unmodified keys and Shift-only non-function keys', () => {
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'K' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: false, alt: false, shift: true, meta: false, key: 'K' }).ok).toBe(false);
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'Enter' }).ok).toBe(false);
  });

  it('accepts Ctrl, Alt, or Meta chords and function keys F1–F12', () => {
    expect(validateCustomChord(ctrlK)).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: true, shift: false, meta: false, key: 'P' })).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: true, key: 'J' })).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: false, shift: false, meta: false, key: 'F2' })).toEqual({ ok: true });
    expect(validateCustomChord({ ctrl: false, alt: false, shift: true, meta: false, key: 'F12' })).toEqual({ ok: true });
  });
});

describe('persistence codecs', () => {
  it('round-trips versioned overrides including explicit unbinds and unknown command IDs', () => {
    const serialized = serializeShortcutOverrides({
      'search.open': [ctrlShiftK],
      'files.quickOpen': [],
      'future.command': [{ ctrl: false, alt: true, shift: false, meta: false, key: 'R' }],
    });
    expect(JSON.parse(serialized)).toEqual({
      version: 1,
      bindings: {
        'search.open': ['Control+Shift+K'],
        'files.quickOpen': [],
        'future.command': ['Alt+R'],
      },
    });
    expect(parseShortcutOverrides(serialized)).toEqual({
      'search.open': [ctrlShiftK],
      'files.quickOpen': [],
      'future.command': [{ ctrl: false, alt: true, shift: false, meta: false, key: 'R' }],
    });
  });

  it('rejects tampered/invalid persisted chords (e.g. unmodified K, Escape) while preserving valid entries', () => {
    expect(parseShortcutOverrides(null)).toEqual({});
    expect(parseShortcutOverrides('{bad json')).toEqual({});
    expect(parseShortcutOverrides(JSON.stringify({ version: 2, bindings: {} }))).toEqual({});
    const mixed = JSON.stringify({
      version: 1,
      bindings: {
        'search.open': ['Escape', 'K', 'Shift+K', 'Control+Shift+K', 'not-a-key'],
        'tampered.only': ['K', 'Escape'],
        'files.quickOpen': 'not-an-array',
        'explicit.unbind': [],
      },
    });
    expect(parseShortcutOverrides(mixed)).toEqual({
      'search.open': [ctrlShiftK],
      'explicit.unbind': [],
    });
  });
});

describe('matching, formatting, resolution, and conflict mutations', () => {
  it('matches dual-modifier defaults including Ctrl+Meta, and narrows to exact chord after customization', () => {
    const defaults = [ctrlK, metaK];
    expect(matchesEffectiveBindings(ctrlK, defaults)).toBe(true);
    expect(matchesEffectiveBindings(metaK, defaults)).toBe(true);
    expect(matchesEffectiveBindings({ ctrl: true, alt: false, shift: false, meta: true, key: 'K' }, defaults)).toBe(true);
    expect(matchesEffectiveBindings(ctrlShiftK, defaults)).toBe(false);

    const customized = [ctrlK];
    expect(matchesEffectiveBindings(ctrlK, customized)).toBe(true);
    expect(matchesEffectiveBindings(metaK, customized)).toBe(false);
    expect(matchesEffectiveBindings({ ctrl: true, alt: false, shift: false, meta: true, key: 'K' }, customized)).toBe(false);
    expect(matchesEffectiveBindings(ctrlK, [])).toBe(false);
  });

  it('matches Shift+/ for uncustomized allowShiftForDefault commands only', () => {
    const entries = resolveShortcutEntries(sampleCatalog, {});
    const toggle = entries.find((entry) => entry.command.id === 'track.toggleReport')!;
    expect(matchesCommandEntry(ctrlSlash, toggle)).toBe(true);
    expect(matchesCommandEntry({ ...ctrlSlash, shift: true }, toggle)).toBe(true);
    expect(matchesCommandEntry({ ...metaSlash, shift: true }, toggle)).toBe(true);
    expect(matchesCommandEntry({ ctrl: true, alt: false, shift: true, meta: false, key: '?' }, toggle)).toBe(false);

    // Conflict check catches Ctrl+Shift+/ against default track.toggleReport.
    expect(findShortcutConflicts(sampleCatalog, {}, 'search.open', { ...ctrlSlash, shift: true }).map((e) => e.command.id))
      .toEqual(['track.toggleReport']);
  });

  it('formats dual-modifier defaults and custom chords for display and ARIA', () => {
    expect(formatBindingsDisplay([ctrlK, metaK], 'apple')).toBe('⌘K');
    expect(formatBindingsDisplay([ctrlK, metaK], 'other')).toBe('Ctrl+K');
    expect(formatBindingsForAria([ctrlK, metaK])).toBe('Control+K Meta+K');

    expect(formatBindingsDisplay([ctrlShiftK], 'apple')).toBe('⌃⇧K');
    expect(formatBindingsDisplay([ctrlShiftK], 'other')).toBe('Ctrl+Shift+K');
    expect(formatBindingsForAria([ctrlShiftK])).toBe('Control+Shift+K');

    expect(formatChordForDisplay({ ctrl: false, alt: true, shift: true, meta: true, key: 'Space' }, 'apple')).toBe('⌥⇧⌘␣');
    expect(formatChordForDisplay({ ctrl: true, alt: false, shift: false, meta: false, key: 'Plus' }, 'other')).toBe('Ctrl+Plus');
    expect(formatChordForDisplay({ ctrl: false, alt: false, shift: false, meta: true, key: 'Enter' }, 'apple')).toBe('⌘↵');
    expect(formatChordForDisplay({ ctrl: true, alt: false, shift: false, meta: false, key: 'Enter' }, 'other')).toBe('Ctrl+↵');
    expect(formatChordForDisplay({ ctrl: false, alt: false, shift: false, meta: true, key: 'PageUp' }, 'apple')).toBe('⌘PageUp');
    expect(formatChordForDisplay({ ctrl: true, alt: false, shift: false, meta: false, key: 'PageUp' }, 'other')).toBe('Ctrl+PageUp');
    expect(formatChordForDisplay(metaK, 'other')).toBe('Super+K');
    expect(formatBindingsForAria([{ ctrl: true, alt: false, shift: false, meta: false, key: 'Plus' }])).toBe('Control+Plus');
    expect(formatBindingsForAria([{ ctrl: true, alt: false, shift: false, meta: false, key: 'Space' }])).toBe('Control+Space');

    expect(formatBindingsDisplay([], 'apple')).toBeNull();
    expect(formatBindingsDisplay([], 'other')).toBeNull();
    expect(formatBindingsForAria([])).toBeUndefined();
  });

  it('detects overlapping-scope conflicts for bind and reset, and supports Replace, Unbind, Reset, and Reset all', () => {
    expect(scopesOverlap('global', 'track')).toBe(true);
    expect(scopesOverlap('track', 'track')).toBe(true);

    const conflicts = findShortcutConflicts(sampleCatalog, {}, 'files.quickOpen', ctrlK);
    expect(conflicts.map((entry) => entry.command.id)).toEqual(['search.open']);
    expect(findShortcutConflicts(sampleCatalog, {}, 'search.open', ctrlK)).toEqual([]);

    const replaced = applyShortcutBinding(sampleCatalog, {}, 'files.quickOpen', ctrlK, { replaceConflicts: true });
    expect(replaced['search.open']).toEqual([]);
    expect(replaced['files.quickOpen']).toEqual([ctrlK]);
    expect(hasShortcutCustomizations(sampleCatalog, replaced)).toBe(true);

    // Resetting search.open now conflicts with files.quickOpen (which holds Ctrl+K).
    expect(findShortcutResetConflicts(sampleCatalog, replaced, 'search.open').map((entry) => entry.command.id))
      .toEqual(['files.quickOpen']);
    const afterResetWithReplace = resetShortcut(replaced, 'search.open', { catalog: sampleCatalog, replaceConflicts: true });
    expect(afterResetWithReplace['search.open']).toBeUndefined();
    expect(afterResetWithReplace['files.quickOpen']).toEqual([]);

    // Unbinding a default-unbound command stays non-customized.
    const unboundDefaultEmpty = unbindShortcut(sampleCatalog, {}, 'report.recent');
    expect(hasShortcutCustomizations(sampleCatalog, unboundDefaultEmpty)).toBe(false);

    // Reset all preserves unknown IDs while clearing catalog overrides.
    const withUnknown = { ...afterResetWithReplace, 'plugin.extra': [ctrlShiftK] };
    const afterResetAll = resetAllShortcuts(withUnknown, sampleCatalog);
    expect(hasShortcutCustomizations(sampleCatalog, afterResetAll)).toBe(false);
    expect(afterResetAll['plugin.extra']).toEqual([ctrlShiftK]);
  });

  it('restores dual-modifier default bindings when re-recording either Ctrl or Meta half, including conflict detection and Replace', () => {
    // Re-recording Ctrl+K or Meta+K on an already-default or customized search.open restores [ctrlK, metaK] with no override.
    for (const half of [ctrlK, metaK]) {
      const fromDefault = applyShortcutBinding(sampleCatalog, {}, 'search.open', half);
      expect(fromDefault['search.open']).toBeUndefined();
      expect(hasShortcutCustomizations(sampleCatalog, fromDefault)).toBe(false);

      const customized = applyShortcutBinding(sampleCatalog, {}, 'search.open', ctrlShiftK);
      const restored = applyShortcutBinding(sampleCatalog, customized, 'search.open', half);
      expect(restored['search.open']).toBeUndefined();
      const entry = resolveShortcutEntries(sampleCatalog, restored).find((item) => item.command.id === 'search.open')!;
      expect(entry.isCustomized).toBe(false);
      expect(entry.effectiveBindings).toEqual([ctrlK, metaK]);
    }

    // If another command stole Meta+K while search.open was unbound, re-recording Ctrl+K on search.open
    // detects the conflict on the paired half too, and Replace clears the thief and restores both defaults.
    const stolenMetaK = applyShortcutBinding(sampleCatalog, {}, 'files.quickOpen', metaK, { replaceConflicts: true });
    expect(stolenMetaK['search.open']).toEqual([]);
    expect(findShortcutConflicts(sampleCatalog, stolenMetaK, 'search.open', ctrlK).map((e) => e.command.id))
      .toEqual(['files.quickOpen']);
    const afterReplace = applyShortcutBinding(sampleCatalog, stolenMetaK, 'search.open', ctrlK, { replaceConflicts: true });
    expect(afterReplace['search.open']).toBeUndefined();
    expect(afterReplace['files.quickOpen']).toEqual([]);
    const searchEntry = resolveShortcutEntries(sampleCatalog, afterReplace).find((item) => item.command.id === 'search.open')!;
    expect(searchEntry.isCustomized).toBe(false);
    expect(searchEntry.effectiveBindings).toEqual([ctrlK, metaK]);
  });
});
