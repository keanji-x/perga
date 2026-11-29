import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useLightbox, type LightboxMedia } from '@astryxdesign/core/Lightbox';
import { useLayerDismissal } from '../layer/public.tsx';
import { useState } from '../state/public.ts';

/**
 * Shared portal Lightbox controller (`hasZoom: true`). Mounts its `<dialog>` into
 * `document.body` on first open and closes automatically if `media` becomes empty.
 */
export function usePortalLightbox(media: LightboxMedia[]) {
  const [mounted, setMounted] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const lightbox = useLightbox({ media, hasZoom: true, ref: dialog });
  // Share Escape ownership with the sheet that launched this native dialog.
  useLayerDismissal({
    isActive: lightbox.isOpen,
    getContainer: () => dialog.current,
    isPresent: () => dialog.current?.open === true,
    onDismiss: lightbox.close,
  });

  useEffect(() => {
    if (media.length === 0 && lightbox.isOpen) lightbox.close();
  }, [lightbox, media.length]);

  const open = useCallback((index?: number) => {
    setMounted(true);
    lightbox.open(index);
  }, [lightbox]);

  const portal = mounted && media.length > 0
    ? createPortal(lightbox.element, document.body)
    : null;

  return { open, close: lightbox.close, isOpen: lightbox.isOpen, portal };
}
