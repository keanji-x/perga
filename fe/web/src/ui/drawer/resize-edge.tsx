// The drawer's resize edge: a focusable window splitter down the card's leading side. Its mount is the drag's lifetime — the drawer renders it only while open on a desktop viewport with a caller's contract, so a close, a compact viewport or a lost contract unmounts it, and the unmount ends a drag still held, keeping the width last laid out.

import { useEffect, type RefObject } from 'react';
import { useState } from '../state/public.ts';
import styles from './drawer.module.css';
import type { PaneResizeGroup } from './resize-group.ts';
import { useSplitterDrag } from './use-splitter-drag.ts';

/** Where the dragged edge went, in rem; `null` is the default width. The caller owns, applies and remembers it: `onPreview` once a frame while the edge moves, `onCommit` when it settles. The drawer stamps `data-nc-drawer-resizable` so the caller's stylesheet can apply the width only while this drawer is open. */
export type DrawerResize = Readonly<{ onPreview: (rem: number | null) => void; onCommit: (rem: number | null) => void }>;

/** One arrow press moves the edge this far. */
const KEY_STEP_REM = 1;

const remPx = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

export function ResizeEdge({ resize, panelRef, scrollRef, group = null }: {
  resize: DrawerResize;
  group?: PaneResizeGroup | null;
  panelRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  /* The card's share of its containing block, for the separator's value. Measured, not derived: the span's clamp belongs to the caller's stylesheet. A passive effect: the card's ref is the parent's, attached after this child's layout effects run. */
  const [percent, setPercent] = useState<number | null>(null);
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    const measure = () => {
      const region = (group === null ? panel.offsetParent : group.host.current?.offsetParent)?.clientWidth ?? 0;
      setPercent(region > 0 ? Math.round(panel.getBoundingClientRect().width / region * 100) : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => { observer.disconnect(); };
  }, [panelRef, group]);

  const { dragging, props } = useSplitterDrag<number | null, number>({
    axis: 'x',
    scrollRef,
    group,
    startDrag: () => panelRef.current?.getBoundingClientRect().width ?? 0,
    valueAt: (startPx, deltaX) => (startPx - deltaX) / remPx(),
    onPreview: (rem) => {
      resize.onPreview(rem);
      return rem === null ? null : (panelRef.current?.getBoundingClientRect().width ?? 0) / remPx();
    },
    onCommit: resize.onCommit,
    resetValue: () => null,
    stepValue: (direction) => {
      const panel = panelRef.current;
      return panel === null ? null : panel.getBoundingClientRect().width / remPx() + (direction === -1 ? KEY_STEP_REM : -KEY_STEP_REM);
    },
  });

  return (
    <div
      className={styles.handle}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize conversation"
      aria-valuenow={percent ?? undefined}
      /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- as above: the splitter takes focus so arrows and Home can move it. */
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      data-nc-resizing={dragging ? '' : undefined}
      {...props}
    />
  );
}
