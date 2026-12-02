import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../icon/public.tsx';
import { useLayer, useLayerDismissal } from '../layer/public.tsx';
import { useState } from '../state/public.ts';
import styles from './selection-action.module.css';

export type SelectionAnchorRect = Readonly<{
  left: number;
  top: number;
  right: number;
  bottom: number;
}>;

const COARSE_POINTER_QUERY = '(pointer: coarse)';
const EDGE_MARGIN = 12;
const VERTICAL_GAP = 10;
const ESTIMATED_PILL_HEIGHT = 34;

const SELECTION_KEYS: readonly string[] = Object.freeze([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/** Subscribes to `(pointer: coarse)` changes so desktop-only selection affordances stay quiet on touch devices. */
export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(
    () => globalThis.matchMedia?.(COARSE_POINTER_QUERY).matches ?? false,
  );
  useEffect(() => {
    const media = globalThis.matchMedia?.(COARSE_POINTER_QUERY);
    if (media === undefined) return;
    const sync = () => setCoarse(media.matches);
    sync();
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, [setCoarse]);
  return coarse;
}

export function isSelectionModifyingKey(event: KeyboardEvent): boolean {
  if (event.key === 'Escape') return false;
  if (event.shiftKey && SELECTION_KEYS.includes(event.key)) return true;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') return true;
  return false;
}

/** Shared desktop DOM selection observer with Escape-safe keyup filtering and automatic scroll/collapse dismissal. */
export function useDomSelectionAction<T>(
  containerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  readSelection: (container: HTMLElement) => T | null,
) {
  const [pending, setPending] = useState<T | null>(null);
  const coarsePointer = useCoarsePointer();
  const active = enabled && !coarsePointer;
  const readRef = useRef(readSelection);
  readRef.current = readSelection;

  useEffect(() => {
    if (!active) {
      setPending(null);
      return;
    }
    const container = containerRef.current;
    if (container === null) return;

    const update = () => {
      setPending(readRef.current(container));
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-nc-selection-action]') !== null) {
        return;
      }
      update();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isSelectionModifyingKey(event)) return;
      update();
    };
    const clear = () => setPending(null);
    const onSelectionChange = () => {
      const selection = window.getSelection();
      if (selection === null || selection.isCollapsed || selection.toString().trim() === '') {
        setPending(null);
      }
    };

    document.addEventListener('mouseup', onMouseUp);
    container.addEventListener('keyup', onKeyUp);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', clear, true);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      container.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', clear, true);
    };
  }, [active, containerRef, setPending]);

  const dismiss = () => {
    setPending(null);
    window.getSelection()?.removeAllRanges();
  };

  return { pending: active ? pending : null, dismiss };
}

/** Desktop-only floating Editorial Silk pill anchored near a text selection and registered in Perga's layer stack. */
export function SelectionActionPopover({
  rect,
  label = 'Comment',
  meta,
  onAction,
  onDismiss,
}: Readonly<{
  rect: SelectionAnchorRect | null;
  label?: string;
  meta?: string;
  onAction: () => void;
  onDismiss: () => void;
}>) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const open = rect !== null;
  const layerRef = useLayer(open);
  const connectAnchor = useCallback((node: HTMLDivElement | null) => {
    anchorRef.current = node;
    const release = layerRef(node);
    return () => {
      release?.();
      anchorRef.current = null;
    };
  }, [layerRef]);

  useLayerDismissal({
    isActive: open,
    onDismiss,
    getContainer: () => anchorRef.current,
  });

  if (rect === null || typeof document === 'undefined') return null;

  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const viewportHeight = typeof window === 'undefined' ? 800 : window.innerHeight;
  const centerX = (rect.left + rect.right) / 2;
  const clampedX = Math.max(EDGE_MARGIN + 64, Math.min(viewportWidth - EDGE_MARGIN - 64, centerX));
  const placeAbove = rect.top >= ESTIMATED_PILL_HEIGHT + VERTICAL_GAP + EDGE_MARGIN;
  const rawTop = placeAbove ? rect.top - VERTICAL_GAP : rect.bottom + VERTICAL_GAP;
  const clampedTop = placeAbove
    ? Math.max(EDGE_MARGIN + ESTIMATED_PILL_HEIGHT, Math.min(viewportHeight - EDGE_MARGIN, rawTop))
    : Math.max(EDGE_MARGIN, Math.min(viewportHeight - EDGE_MARGIN - ESTIMATED_PILL_HEIGHT, rawTop));

  return createPortal(
    <div
      ref={connectAnchor}
      popover="manual"
      className={styles.anchor}
      data-nc-selection-action=""
      data-nc-placement={placeAbove ? 'above' : 'below'}
      style={{ left: `${clampedX}px`, top: `${clampedTop}px` }}
    >
      <button
        type="button"
        className={styles.button}
        onMouseDown={(event) => {
          // Keep the browser selection intact until click fires.
          event.preventDefault();
        }}
        onClick={onAction}
      >
        <Icon name="chat" size="xs" />
        <span className={styles.label}>{label}</span>
        {meta !== undefined && meta !== '' && <span className={styles.meta}>{meta}</span>}
      </button>
    </div>,
    document.body,
  );
}
