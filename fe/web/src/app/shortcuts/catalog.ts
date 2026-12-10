import type { ShortcutCommandDescriptor } from '../../../../core/domain/shortcuts.ts';

export const SHORTCUT_COMMANDS = Object.freeze([
  Object.freeze({ id: 'search.open', label: 'Search conversations', category: 'Navigation', description: 'Search conversations across your workspace.', defaultKey: 'K' }),
  Object.freeze({ id: 'files.quickOpen', label: 'Open a file', category: 'Navigation', description: 'Search and open files in the current track workspace.', defaultKey: 'P' }),
  Object.freeze({ id: 'track.toggleReport', label: 'Toggle report', category: 'View', description: 'Show or hide the track report while a conversation is open.', defaultKey: '/', allowShiftForDefault: true }),
  Object.freeze({ id: 'workspace.toggleSidebar', label: 'Toggle sidebar', category: 'View', description: 'Show or hide the desktop workspace sidebar.', defaultKey: '\\' }),
] as const satisfies readonly ShortcutCommandDescriptor[]);

export type ShortcutCommandId = (typeof SHORTCUT_COMMANDS)[number]['id'];
