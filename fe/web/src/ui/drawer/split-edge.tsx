// Invisible horizontal split edge inside the 8px recessed gap between stacked desktop drawer cards.
// Rests transparent; reveals a subtle 2px hairline on hover, focus or drag, mirroring ResizeEdge.

import type { RefObject } from 'react';
import styles from './drawer.module.css';
import type { PaneResizeGroup } from './resize-group.ts';
import { useSplitterDrag } from './use-splitter-drag.ts';

const MIN_RATIO = 0.22;
const MAX_RATIO = 0.78;
const KEY_STEP = 0.04;
const DEFAULT_RATIO = 0.5;

function clampRatio(value: number): number {
  return Math.max(MIN_RATIO, Math.min(MAX_RATIO, value));
}

export function SplitEdge({
  ratio,
  hostRef,
  scrollRef,
  group = null,
  onPreview,
  onCommit,
  onDraggingChange,
}: {
  ratio: number;
  hostRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  group?: PaneResizeGroup | null;
  onPreview: (next: number) => void;
  onCommit: (next: number) => void;
  onDraggingChange: (dragging: boolean) => void;
}) {
  const { dragging, props } = useSplitterDrag<number, Readonly<{ startRatio: number; hostHeight: number }>>({
    axis: 'y',
    scrollRef,
    group,
    startDrag: () => {
      const hostHeight = hostRef.current?.clientHeight ?? 0;
      return hostHeight > 0 ? { startRatio: ratio, hostHeight } : null;
    },
    valueAt: ({ startRatio, hostHeight }, deltaY) => clampRatio(startRatio + deltaY / hostHeight),
    onPreview: (next) => {
      const clamped = clampRatio(next);
      onPreview(clamped);
      return clamped;
    },
    onCommit,
    onDraggingChange,
    resetValue: () => DEFAULT_RATIO,
    stepValue: (direction) => clampRatio(ratio + direction * KEY_STEP),
  });

  return (
    <div
      className={styles.splitHandle}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize panel split"
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={Math.round(MIN_RATIO * 100)}
      aria-valuemax={Math.round(MAX_RATIO * 100)}
      /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- focusable ARIA window splitter */
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      data-nc-resizing={dragging ? '' : undefined}
      {...props}
    />
  );
}
