import { lazy, useEffect, type Ref } from 'react';

import type { TerminalConnectionStatus, XtermViewHandle } from './xterm-view.tsx';
import { useState } from '../../ui/state/public.ts';

export type { TerminalConnectionStatus, XtermViewHandle } from './xterm-view.tsx';

const XtermView = lazy(async () => {
  const module = await import('./xterm-view.tsx');
  return { default: module.XtermView };
});

function readDocumentTheme(): 'light' | 'dark' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function TerminalSurface({ terminalId, visible = true, focused = false, resizeFrozen = false, viewRef, onStatusChange }: {
  terminalId: string;
  visible?: boolean;
  focused?: boolean;
  resizeFrozen?: boolean;
  viewRef?: Ref<XtermViewHandle>;
  onStatusChange?: (status: TerminalConnectionStatus) => void;
}) {
  const [resolved, setResolved] = useState<'light' | 'dark'>(readDocumentTheme);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => { setResolved(readDocumentTheme()); };
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return <XtermView ref={viewRef} terminalId={terminalId} theme={resolved} visible={visible} focused={focused} resizeFrozen={resizeFrozen} onStatusChange={onStatusChange} />;
}
