// Shared pointer capture, rAF coalescing, reading-place preservation, unmount commit,
// and keyboard stepping for ARIA window splitters in ui/drawer (ResizeEdge and SplitEdge).

import { useEffectEvent, useLayoutEffect, useRef, type HTMLAttributes, type RefObject } from 'react';
import { useState } from '../state/public.ts';
import { withScrollRestoration } from './follow-scroll.ts';
import { capturePaneReadingPlaces, restorePaneReadingPlaces, type PaneReadingPlace, type PaneResizeGroup } from './resize-group.ts';

type Drag<TValue, TAnchor> = {
  pointerId: number;
  startPos: number;
  anchor: TAnchor;
  places: readonly PaneReadingPlace[];
  frame: number;
  pending: TValue | undefined;
  settled: TValue | undefined;
  hasSettled: boolean;
};

export function useSplitterDrag<TValue, TAnchor>({
  axis,
  scrollRef,
  group,
  startDrag,
  valueAt,
  onPreview,
  onCommit,
  onDraggingChange,
  resetValue,
  stepValue,
}: Readonly<{
  axis: 'x' | 'y';
  scrollRef: RefObject<HTMLDivElement | null>;
  group: PaneResizeGroup | null;
  /** Capture drag origin on primary pointerdown; return null to ignore the press. */
  startDrag: () => TAnchor | null;
  /** Compute next value from pointer delta (px) and captured origin. */
  valueAt: (anchor: TAnchor, deltaPx: number) => TValue;
  /** Apply preview synchronously inside scroll restoration and return the laid-out value to commit. */
  onPreview: (value: TValue) => TValue;
  onCommit: (value: TValue) => void;
  onDraggingChange?: (dragging: boolean) => void;
  /** Target value for double-click and Home key. */
  resetValue: () => TValue;
  /** Target value for Arrow step (-1 for ArrowLeft/ArrowUp, +1 for ArrowRight/ArrowDown). */
  stepValue: (direction: -1 | 1) => TValue;
}>): Readonly<{
  dragging: boolean;
  props: Pick<
    HTMLAttributes<HTMLDivElement>,
    | 'onMouseDown'
    | 'onPointerDown'
    | 'onPointerMove'
    | 'onPointerUp'
    | 'onPointerCancel'
    | 'onLostPointerCapture'
    | 'onDoubleClick'
    | 'onKeyDown'
  >;
}> {
  const drag = useRef<Drag<TValue, TAnchor> | null>(null);
  const [dragging, setDragging] = useState(false);

  const settleUnmount = useEffectEvent((hasSettled: boolean, settled: TValue | undefined) => {
    if (hasSettled) onCommit(settled as TValue);
    onDraggingChange?.(false);
  });

  // Layout cleanup ensures an unmount mid-drag commits on the latest contract before the next paint.
  useLayoutEffect(() => () => {
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
    settleUnmount(current.hasSettled, current.settled);
  }, []);

  const previewWithRestoration = (places: readonly PaneReadingPlace[], value: TValue): TValue =>
    withScrollRestoration(places.map(({ pane }) => pane), () => {
      const laid = onPreview(value);
      restorePaneReadingPlaces(places);
      return laid;
    });

  const settle = (value: TValue) => {
    const laid = previewWithRestoration(capturePaneReadingPlaces(scrollRef.current, group), value);
    onCommit(laid);
  };

  const applyPending = () => {
    const current = drag.current;
    if (current === null || current.pending === undefined) return;
    const next = current.pending;
    current.pending = undefined;
    current.settled = previewWithRestoration(current.places, next);
    current.hasSettled = true;
  };

  const endDrag = () => {
    const current = drag.current;
    if (current === null) return;
    cancelAnimationFrame(current.frame);
    applyPending();
    drag.current = null;
    setDragging(false);
    onDraggingChange?.(false);
    if (current.hasSettled) onCommit(current.settled as TValue);
  };

  const decreaseKey = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
  const increaseKey = axis === 'x' ? 'ArrowRight' : 'ArrowDown';

  return {
    dragging,
    props: {
      /* No focus and no text selection from a press: the drag leaves the caret where the reader left it. */
      onMouseDown: (event) => { event.preventDefault(); },
      onPointerDown: (event) => {
        if (event.button !== 0 || drag.current !== null) return;
        const anchor = startDrag();
        if (anchor === null) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          startPos: axis === 'x' ? event.clientX : event.clientY,
          anchor,
          places: capturePaneReadingPlaces(scrollRef.current, group),
          frame: 0,
          pending: undefined,
          settled: undefined,
          hasSettled: false,
        };
        setDragging(true);
        onDraggingChange?.(true);
      },
      onPointerMove: (event) => {
        const current = drag.current;
        if (current === null || event.pointerId !== current.pointerId) return;
        const hadPending = current.pending !== undefined;
        const pos = axis === 'x' ? event.clientX : event.clientY;
        current.pending = valueAt(current.anchor, pos - current.startPos);
        if (!hadPending) current.frame = requestAnimationFrame(applyPending);
      },
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture: endDrag,
      onDoubleClick: () => { settle(resetValue()); },
      onKeyDown: (event) => {
        const direction = event.key === decreaseKey ? -1 : event.key === increaseKey ? 1 : null;
        if (direction === null && event.key !== 'Home') return;
        event.preventDefault();
        settle(direction === null ? resetValue() : stepValue(direction));
      },
    },
  };
}
