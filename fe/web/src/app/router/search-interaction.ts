import { useEffect } from 'react';
import { isImeKeyEvent } from '../../ui/utils/public.ts';

export function waitForSearchPause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Search was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 140);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function openModalDialogs(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(':is([role="dialog"][aria-modal="true"], dialog:modal)'))
    .filter(dialog => dialog.getClientRects().length > 0 && dialog.closest('[hidden]') === null);
}

export function modalIsOpen(): boolean {
  return openModalDialogs().length > 0;
}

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
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest('[data-nc-xterm]')) return;
      event.preventDefault();
      const dialogs = openModalDialogs();
      if (dialogs.length === 0 || (allowOverSingleModal && dialogs.length === 1)) open();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [allowOverSingleModal, key, open]);
}
