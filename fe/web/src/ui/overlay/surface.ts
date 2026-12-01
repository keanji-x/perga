import { useCallback, useLayoutEffect, useRef } from 'react';
import { useFloatingDismissal } from '../layer/public.tsx';
import { readSurfaceFrame } from '../motion/geometry.ts';
import { useSurfacePresence } from '../motion/surface-presence.ts';
import { useState } from '../state/public.ts';
import styles from './overlay.module.css';

export { styles as overlayStyles };

export function useOverlay(open: boolean) {
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [popupElement, setPopupElement] = useState<HTMLDivElement | null>(null);
  const setPopup = useCallback((node: HTMLDivElement | null) => {
    popup.current = node;
    setPopupElement(node);
  }, [setPopupElement]);
  const positioner = useRef<HTMLDivElement>(null);
  const canDismiss = useFloatingDismissal({
    isActive: open,
    getContainer: () => popup.current,
    getAnchor: () => trigger,
    isPresent: () => trigger?.isConnected === true && trigger.closest('[inert], [hidden]') === null,
  });
  useLayoutEffect(() => {
    // Base UI retains its focus manager through the exit animation. Return focus
    // now if the closing popup still owns it, and respect any newer focus owner.
    const element = popup.current;
    if (!open && element?.contains(element.ownerDocument.activeElement)) {
      trigger?.focus({ preventScroll: true });
    }
  }, [open, trigger]);
  // Keep popups inside the modal's accessibility boundary and outside its clipped, animated panel.
  const owner = trigger?.closest<HTMLElement>('dialog, [popover]:popover-open, [data-nc-dialog-portal] > [role="dialog"]');
  const container = owner?.querySelector<HTMLElement>(':scope > [data-nc-dialog-overlays]') ?? owner ?? undefined;
  return { trigger, setTrigger, popup, setPopup, mounted: popupElement !== null, positioner, canDismiss, container };
}

export function useOverlayLift(open: boolean, { positioner, popup, mounted }: ReturnType<typeof useOverlay>) {
  useSurfacePresence({
    // Base UI awaits the popup's finite Web Animations before unmounting it.
    open, present: mounted, enabled: true, onExited: () => {},
    parts: { kind: 'single', primary: { element: popup, readFrame: () => readSurfaceFrame(positioner.current) } },
    geometry: { kind: 'lift', origin: { kind: 'surface-center' } },
  });
}
