import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '../button/public.tsx';
import { Icon } from '../icon/public.tsx';
import { canDismissOnBackdrop, useLayerDismissal } from '../layer/public.tsx';
import { useState } from '../state/public.ts';
import { isImeKeyEvent } from '../utils/public.ts';
import styles from './lightbox.module.css';

export type LightboxMedia = Readonly<{ src: string; alt: string }>;

const panStep = 1 / 8;
const swipeThreshold = 1 / 8;

type LightboxProps = {
  media: readonly LightboxMedia[];
  index: number;
  opener: HTMLElement;
  onNavigate: (index: number) => void;
  onClose: () => void;
};

function Lightbox({ media, index, opener, onNavigate, onClose }: LightboxProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const backdropPress = useRef(false);
  const touchStart = useRef<{ id: number; x: number; y: number } | null>(null);
  const [zoomedSrc, setZoomedSrc] = useState<string | null>(null);
  const image = media[index];
  const gallery = media.length > 1;
  const zoomed = zoomedSrc === image.src;
  const swipeEnabled = gallery && !zoomed;
  const dismissal = useLayerDismissal({
    isActive: true,
    getContainer: () => dialog.current,
    isPresent: () => dialog.current?.open === true,
    onDismiss: onClose,
  });

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      opener.focus({ preventScroll: true });
    };
  }, [opener]);

  useLayoutEffect(() => {
    const viewport = stage.current!;
    // A non-passive listener prevents modified wheel input from also zooming the browser.
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (event.deltaY !== 0) setZoomedSrc(event.deltaY < 0 ? image.src : null);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [image.src, setZoomedSrc]);

  useLayoutEffect(() => {
    if (!zoomed) return;
    const viewport = stage.current!;
    const rtl = getComputedStyle(viewport).direction === 'rtl';
    viewport.scrollTo({
      left: (viewport.scrollWidth - viewport.clientWidth) / (rtl ? -2 : 2),
      top: (viewport.scrollHeight - viewport.clientHeight) / 2,
      behavior: 'instant',
    });
  }, [zoomed]);

  function navigate(step: number) {
    const next = index + step;
    if (next < 0 || next >= media.length) return;
    setZoomedSrc(null);
    onNavigate(next);
  }

  function navigateHorizontally(step: number) {
    const rtl = getComputedStyle(stage.current!).direction === 'rtl';
    navigate(rtl ? -step : step);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || isImeKeyEvent(event.nativeEvent)) return;
    const { key } = event;
    if (key === '+' || key === '=' || key === '-' || key === '0') {
      event.preventDefault();
      setZoomedSrc(key === '+' || key === '=' ? image.src : null);
      return;
    }

    const x = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
    const y = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0;
    if (zoomed && (x !== 0 || y !== 0)) {
      event.preventDefault();
      const viewport = stage.current!;
      viewport.scrollBy({
        left: x * Math.round(viewport.clientWidth * panStep),
        top: y * Math.round(viewport.clientHeight * panStep),
        behavior: 'instant',
      });
    } else if (gallery && x !== 0) {
      event.preventDefault();
      navigateHorizontally(x);
    }
  }

  function onTouchStart(event: PointerEvent<HTMLDivElement>) {
    if (!swipeEnabled || event.pointerType !== 'touch' || !event.isPrimary) return;
    touchStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function onTouchEnd(event: PointerEvent<HTMLDivElement>) {
    const start = touchStart.current;
    if (start?.id !== event.pointerId) return;
    touchStart.current = null;
    if (!swipeEnabled) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) >= event.currentTarget.clientWidth * swipeThreshold) {
      navigateHorizontally(dx < 0 ? 1 : -1);
    }
  }

  function toggleZoom() {
    setZoomedSrc(zoomed ? null : image.src);
  }

  /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- The native modal handles gallery keys and backdrop clicks alongside named buttons. */
  return <dialog ref={dialog} className={styles.dialog}
    aria-label={gallery || image.alt === '' ? 'Media viewer' : image.alt}
    onKeyDown={onKeyDown}
    onCancel={event => {
      event.preventDefault();
      if (dismissal.shouldDismissOnCloseRequest()) onClose();
    }}
    onPointerDown={event => {
      backdropPress.current = event.target === event.currentTarget && canDismissOnBackdrop(event.currentTarget);
    }}
    onClick={event => {
      if (backdropPress.current && event.target === event.currentTarget) onClose();
      backdropPress.current = false;
    }}>
    <div className={styles.frame}>
      <header className={styles.toolbar}>
        {gallery && <div className={styles.gallery}>
          <IconButton label="Previous" variant="ghost" isDisabled={index === 0}
            icon={<Icon name="chevron-left" />} onClick={() => navigate(-1)} />
          <span className={styles.counter} aria-live="polite" aria-atomic="true">{index + 1} / {media.length}</span>
          <IconButton label="Next" variant="ghost" isDisabled={index === media.length - 1}
            icon={<Icon name="chevron-right" />} onClick={() => navigate(1)} />
        </div>}
        <div className={styles.actions}>
          <IconButton label="Zoom" variant="ghost" aria-pressed={zoomed}
            icon={<Icon name={zoomed ? 'compact' : 'fullscreen'} />} onClick={toggleZoom} />
          <IconButton ref={closeButton} label="Close" variant="ghost" icon={<Icon name="close" />} onClick={onClose} />
        </div>
      </header>
      <div ref={stage} className={styles.stage}
        data-nc-zoomed={zoomed || undefined} data-nc-swipe={swipeEnabled || undefined}
        role={zoomed ? 'region' : undefined} aria-label={zoomed ? 'Zoomed image' : undefined}
        tabIndex={zoomed ? 0 : -1}
        onPointerDown={onTouchStart} onPointerUp={onTouchEnd}
        onPointerCancel={() => { touchStart.current = null; }}>
        <img className={styles.image} src={image.src} alt={image.alt} draggable={false} onDoubleClick={toggleZoom} />
      </div>
    </div>
  </dialog>;
}

/** Opens an image gallery above its owning surface and returns focus to its trigger on dismissal. */
export function usePortalLightbox(source: LightboxMedia | readonly LightboxMedia[]) {
  const media: readonly LightboxMedia[] = 'src' in source ? [source] : source;
  const [selection, setSelection] = useState<{ index: number; opener: HTMLElement } | null>(null);

  if (selection !== null && media.length === 0) setSelection(null);
  const isOpen = selection !== null && media.length > 0;
  const close = () => setSelection(null);
  const open = (at: number, trigger: HTMLElement) => {
    if (media.length === 0) return;
    setSelection({
      index: Math.max(0, Math.min(at, media.length - 1)),
      opener: trigger,
    });
  };

  return { open, close, isOpen, portal: isOpen
    ? createPortal(<Lightbox media={media} index={Math.min(selection.index, media.length - 1)}
      opener={selection.opener} onNavigate={index => setSelection({ ...selection, index })} onClose={close} />,
    document.body)
    : null };
}
