import { useEffect } from 'react';
import { openModalDialogs } from '../layer/public.tsx';
import { isImeKeyEvent } from '../utils/public.ts';

export const PRESERVE_CTRL_SHORTCUTS_ATTR = 'data-nc-preserve-ctrl-shortcuts';
// DOM query selectors must be static literals.
const preserveCtrlShortcutsSelector: `[${typeof PRESERVE_CTRL_SHORTCUTS_ATTR}]` = '[data-nc-preserve-ctrl-shortcuts]';

export { ShortcutRecorder, type ShortcutRecorderProps } from './recorder.tsx';

export function detectShortcutPlatform(): 'apple' | 'other' {
  const platform = typeof navigator === 'undefined' ? '' :
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
      ?? navigator.platform ?? navigator.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform) ? 'apple' : 'other';
}

export function platformShortcutLabel(key: string): string {
  return detectShortcutPlatform() === 'apple' ? `⌘${key}` : `Ctrl+${key}`;
}

export function useCommandShortcut(
  key: string,
  open: ((event: KeyboardEvent) => void) | undefined,
  { allowOverSingleModal = false, allowShift = false, overrideBrowserShortcut = true }: Readonly<{
    allowOverSingleModal?: boolean;
    allowShift?: boolean;
    overrideBrowserShortcut?: boolean;
  }> = {},
) {
  useEffect(() => {
    if (open === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || (!allowShift && event.shiftKey)
        || event.key.toLowerCase() !== key || isImeKeyEvent(event)) return;
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest(preserveCtrlShortcutsSelector)) return;
      const dialogs = openModalDialogs();
      const canOpen = dialogs.length === 0 || (allowOverSingleModal && dialogs.length === 1);
      if (canOpen || overrideBrowserShortcut) event.preventDefault();
      if (canOpen) open(event);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [allowOverSingleModal, allowShift, key, open, overrideBrowserShortcut]);
}
