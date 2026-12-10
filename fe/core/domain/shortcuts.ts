export type ShortcutPlatform = 'apple' | 'other';
export type KeyChord = Readonly<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean; key: string }>;
export type ShortcutCommandDescriptor = Readonly<{
  id: string; label: string; description?: string; category: string; defaultKey?: string; allowShiftForDefault?: boolean;
}>;
export type ShortcutCatalog = readonly ShortcutCommandDescriptor[];
export type EffectiveBinding = Readonly<{ kind: 'default'; key: string; allowShift: boolean }> | Readonly<{ kind: 'custom'; chord: KeyChord }> | null;
export type ShortcutOverrides = Readonly<Record<string, KeyChord | null>>;
export type ResolvedShortcutEntry = Readonly<{ command: ShortcutCommandDescriptor; binding: EffectiveBinding; isCustomized: boolean }>;
type KeyEventLike = Readonly<{
  key: string; code?: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean; getModifierState?: (key: string) => boolean;
}>;

const FN_RE = /^F([1-9]|1[0-2])$/i;
const IGNORED_RE = /^(?:control|shift|alt|meta|os|altgraph|unidentified|process|dead)$/i;
const EMPTY_OVERRIDES: ShortcutOverrides = Object.freeze({});
const NAMED: Readonly<Record<string, string>> = Object.freeze({
  escape: 'Escape', enter: 'Enter', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', space: 'Space', plus: 'Plus', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
});
const CODE_PUNCT: Readonly<Record<string, string>> = Object.freeze({
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/', Space: 'Space',
});
const MODS: Readonly<Record<string, 'ctrl' | 'alt' | 'shift' | 'meta'>> = Object.freeze({
  control: 'ctrl', ctrl: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift', meta: 'meta', cmd: 'meta', command: 'meta', super: 'meta',
});
const DISPLAY_KEY: Readonly<Record<string, string>> = Object.freeze({
  Space: '␣', Enter: '↵', Escape: 'Esc', Backspace: '⌫', Delete: 'Del', Tab: '⇥', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Plus: '+',
});

export const mayBeShortcutEvent = (e: Pick<KeyEventLike, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>): boolean =>
  e.ctrlKey || e.metaKey || e.altKey || FN_RE.test(e.key);

function canonicalizeKey(raw: string): string | null {
  if (raw === ' ' || raw === '+') return raw === ' ' ? 'Space' : 'Plus';
  if (!raw || IGNORED_RE.test(raw)) return null;
  const fn = FN_RE.exec(raw);
  if (fn !== null) return `F${fn[1]}`;
  if (raw.length === 1) return /^[a-z]$/i.test(raw) ? raw.toUpperCase() : raw.charCodeAt(0) >= 0x21 && raw.charCodeAt(0) <= 0x7e ? raw : null;
  const low = raw.toLowerCase();
  return Object.hasOwn(NAMED, low) ? NAMED[low] : null;
}

export function normalizeKeyboardEvent(e: KeyEventLike): KeyChord | null {
  if (e.getModifierState?.('AltGraph') || !e.key || (e.key.toLowerCase() === 'dead' && !e.altKey)) return null;
  const code = e.code ?? '';
  let key = e.shiftKey && e.key !== '/' && /^Digit[0-9]$/.test(code) ? code.slice(5) : canonicalizeKey(e.key);
  if (key === null && e.altKey) {
    key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit[0-9]$/.test(code) ? code.slice(5) : Object.hasOwn(CODE_PUNCT, code) ? CODE_PUNCT[code] : null;
  }
  return key === null ? null : { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, key };
}

export const serializeKeyChord = (c: KeyChord): string =>
  [c.ctrl && 'Control', c.alt && 'Alt', c.shift && 'Shift', c.meta && 'Meta', c.key].filter(Boolean).join('+');

export function parseKeyChord(raw: string): KeyChord | null {
  const parts = raw.trim().split('+');
  const key = parts.some((p) => !p) ? null : canonicalizeKey(parts[parts.length - 1]);
  if (key === null) return null;
  const m = { ctrl: false, alt: false, shift: false, meta: false };
  for (let i = 0; i < parts.length - 1; i++) {
    const t = parts[i].toLowerCase();
    if (!Object.hasOwn(MODS, t) || m[MODS[t]]) return null;
    m[MODS[t]] = true;
  }
  return { ...m, key };
}

export const chordsEqual = (a: KeyChord, b: KeyChord): boolean =>
  a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta && a.key === b.key;
export const validateCustomChord = (c: KeyChord): Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }> =>
  c.key === 'Escape' ? { ok: false, reason: 'Escape is reserved for canceling and closing dialogs.' }
    : c.ctrl || c.alt || c.meta || FN_RE.test(c.key) ? { ok: true }
      : { ok: false, reason: 'Include Ctrl, Alt, or Cmd/Meta, or use a function key (F1–F12).' };
export const defaultBindingOf = (cmd: ShortcutCommandDescriptor): EffectiveBinding =>
  cmd.defaultKey === undefined ? null : { kind: 'default', key: cmd.defaultKey, allowShift: cmd.allowShiftForDefault === true };
export const isCommandDefaultChord = (cmd: ShortcutCommandDescriptor | undefined, c: KeyChord): boolean =>
  cmd?.defaultKey !== undefined && c.key === cmd.defaultKey && !c.alt && (!c.shift || cmd.allowShiftForDefault === true) && c.ctrl !== c.meta;
export const matchesBinding = (c: KeyChord, b: EffectiveBinding): boolean =>
  b === null ? false : b.kind === 'custom' ? chordsEqual(c, b.chord) : c.key === b.key && !c.alt && (c.ctrl || c.meta) && (!c.shift || b.allowShift);
export const bindingsConflict = (a: EffectiveBinding, b: EffectiveBinding): boolean =>
  a === null || b === null ? false : a.kind === 'custom' ? matchesBinding(a.chord, b) : b.kind === 'custom' ? matchesBinding(b.chord, a) : a.key === b.key;

export function formatBindingDisplay(binding: EffectiveBinding, platform: ShortcutPlatform): string | null {
  if (binding === null) return null;
  const k = (s: string) => (Object.hasOwn(DISPLAY_KEY, s) ? DISPLAY_KEY[s] : s);
  if (binding.kind === 'default') return platform === 'apple' ? `⌘${k(binding.key)}` : `Ctrl+${k(binding.key)}`;
  const c = binding.chord;
  return platform === 'apple'
    ? `${c.ctrl ? '⌃' : ''}${c.alt ? '⌥' : ''}${c.shift ? '⇧' : ''}${c.meta ? '⌘' : ''}${k(c.key)}`
    : [c.ctrl && 'Ctrl', c.alt && 'Alt', c.shift && 'Shift', c.meta && 'Meta', k(c.key)].filter(Boolean).join('+');
}
export const formatBindingAria = (b: EffectiveBinding): string | undefined =>
  b === null ? undefined : b.kind === 'default' ? `Control+${b.key} Meta+${b.key}` : serializeKeyChord(b.chord);

export function parseShortcutOverrides(raw: string | null | undefined, catalog: ShortcutCatalog): ShortcutOverrides {
  if (typeof raw !== 'string' || !raw.trim()) return EMPTY_OVERRIDES;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return EMPTY_OVERRIDES; }
  const obj = typeof parsed === 'object' && parsed !== null ? parsed as { version?: unknown; bindings?: unknown } : null;
  if (obj?.version !== 1 || typeof obj.bindings !== 'object' || obj.bindings === null || Array.isArray(obj.bindings)) return EMPTY_OVERRIDES;
  const result: Record<string, KeyChord | null> = {};
  for (const [id, val] of Object.entries(obj.bindings as Record<string, unknown>)) {
    const cmd = catalog.find((c) => c.id === id);
    if (cmd === undefined) continue;
    if (val === null) { if (cmd.defaultKey !== undefined) result[id] = null; continue; }
    const chord = typeof val === 'string' ? parseKeyChord(val) : null;
    if (chord !== null && validateCustomChord(chord).ok) result[id] = chord;
  }
  return result;
}
export const serializeShortcutOverrides = (overrides: ShortcutOverrides): string => JSON.stringify({
  version: 1, bindings: Object.fromEntries(Object.entries(overrides).map(([id, c]) => [id, c === null ? null : serializeKeyChord(c)])),
});
export const overridesEqual = (a: ShortcutOverrides, b: ShortcutOverrides): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && (a[k] === null ? b[k] === null : b[k] !== null && chordsEqual(a[k], b[k])));
};

export function resolveShortcutEntries(catalog: ShortcutCatalog, overrides: ShortcutOverrides): readonly ResolvedShortcutEntry[] {
  const entries = catalog.map((command): ResolvedShortcutEntry => {
    if (!Object.hasOwn(overrides, command.id)) return { command, binding: defaultBindingOf(command), isCustomized: false };
    const value = overrides[command.id];
    return { command, binding: value === null ? null : { kind: 'custom', chord: value }, isCustomized: !(value === null && command.defaultKey === undefined) };
  });

  // A shipped default may overlap a saved customization.
  const customBindings = entries.flatMap(({ binding }) => binding?.kind === 'custom' ? [binding] : []);
  return entries.map(entry => {
    const { binding } = entry;
    if (binding?.kind === 'default' && customBindings.some(custom => bindingsConflict(binding, custom))) {
      return { ...entry, binding: null };
    }
    return entry;
  });
}
export const findEntryConflicts = (entries: readonly ResolvedShortcutEntry[], id: string, target: EffectiveBinding): readonly ResolvedShortcutEntry[] =>
  target === null ? [] : entries.filter((e) => e.command.id !== id && bindingsConflict(target, e.binding));
export const findConflicts = (catalog: ShortcutCatalog, overrides: ShortcutOverrides, id: string, target: EffectiveBinding): readonly ResolvedShortcutEntry[] =>
  findEntryConflicts(resolveShortcutEntries(catalog, overrides), id, target);

function mutate(catalog: ShortcutCatalog, overrides: ShortcutOverrides, id: string, target: EffectiveBinding, replace: boolean, del: boolean): ShortcutOverrides {
  const next: Record<string, KeyChord | null> = { ...overrides };
  if (replace) for (const { command } of findConflicts(catalog, overrides, id, target)) {
    if (command.defaultKey === undefined) delete next[command.id]; else next[command.id] = null;
  }
  if (del) delete next[id]; else next[id] = target?.kind === 'custom' ? target.chord : null;
  return next;
}
export const applyBinding = (catalog: ShortcutCatalog, overrides: ShortcutOverrides, id: string, chord: KeyChord, replace = false): ShortcutOverrides => {
  const cmd = catalog.find((c) => c.id === id);
  if (cmd === undefined) return overrides;
  const restore = isCommandDefaultChord(cmd, chord);
  return mutate(catalog, overrides, id, restore ? defaultBindingOf(cmd) : { kind: 'custom', chord }, replace, restore);
};
export const unbindCommand = (catalog: ShortcutCatalog, overrides: ShortcutOverrides, id: string): ShortcutOverrides => {
  const cmd = catalog.find((c) => c.id === id);
  return cmd === undefined ? overrides : mutate(catalog, overrides, id, null, false, cmd.defaultKey === undefined);
};
export const resetCommand = (catalog: ShortcutCatalog, overrides: ShortcutOverrides, id: string, replace = false): ShortcutOverrides => {
  const cmd = catalog.find((c) => c.id === id);
  return cmd === undefined ? overrides : mutate(catalog, overrides, id, defaultBindingOf(cmd), replace, true);
};
export { EMPTY_OVERRIDES };
