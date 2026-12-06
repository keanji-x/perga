import type { ShortcutCommandDescriptor } from '../../../../core/domain/shortcuts.ts';

export const SHORTCUT_COMMANDS = Object.freeze([
  Object.freeze({
    id: 'search.open',
    label: 'Search conversations',
    description: 'Search conversations across your workspace.',
    category: 'Navigation',
    scope: 'global',
    defaultBindings: Object.freeze([
      Object.freeze({ ctrl: true, alt: false, shift: false, meta: false, key: 'K' }),
      Object.freeze({ ctrl: false, alt: false, shift: false, meta: true, key: 'K' }),
    ] as const),
  }),
  Object.freeze({
    id: 'files.quickOpen',
    label: 'Open a file',
    description: 'Search and open files in the current track workspace.',
    category: 'Navigation',
    scope: 'track',
    defaultBindings: Object.freeze([
      Object.freeze({ ctrl: true, alt: false, shift: false, meta: false, key: 'P' }),
      Object.freeze({ ctrl: false, alt: false, shift: false, meta: true, key: 'P' }),
    ] as const),
  }),
  Object.freeze({
    id: 'track.toggleReport',
    label: 'Toggle report',
    description: 'Show or hide the track report while a conversation is open.',
    category: 'View',
    scope: 'track',
    allowShiftForDefault: true,
    defaultBindings: Object.freeze([
      Object.freeze({ ctrl: true, alt: false, shift: false, meta: false, key: '/' }),
      Object.freeze({ ctrl: false, alt: false, shift: false, meta: true, key: '/' }),
    ] as const),
  }),
] as const satisfies readonly ShortcutCommandDescriptor[]);

export type ShortcutCommandId = (typeof SHORTCUT_COMMANDS)[number]['id'];
