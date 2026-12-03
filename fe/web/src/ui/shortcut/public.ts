import { useEffect } from 'react';
import { openModalDialogs } from '../layer/public.tsx';
import { isImeKeyEvent } from '../utils/public.ts';

export const PRESERVE_CTRL_SHORTCUTS_ATTR = 'data-nc-preserve-ctrl-shortcuts';
// DOM query selectors must be static literals.
const preserveCtrlShortcutsSelector: `[${typeof PRESERVE_CTRL_SHORTCUTS_ATTR}]` = '[data-nc-preserve-ctrl-shortcuts]';

export function platformShortcutLabel(key: string): string {
  const platform = typeof navigator === 'undefined' ? '' :
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
      ?? navigator.platform ?? navigator.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform) ? `⌘${key}` : `Ctrl+${key}`;
}

export function useCommandShortcut(
  key: string,
  open: (() => void) | undefined,
  { allowOverSingleModal = false }: Readonly<{ allowOverSingleModal?: boolean }> = {},
) {
  useEffect(() => {
    if (open === undefined) return;
    const onKey = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== key
        || isImeKeyEvent(event)) return;
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest(preserveCtrlShortcutsSelector)) return;
      event.preventDefault();
      const dialogs = openModalDialogs();
      if (dialogs.length === 0 || (allowOverSingleModal && dialogs.length === 1)) open();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [allowOverSingleModal, key, open]);
}
