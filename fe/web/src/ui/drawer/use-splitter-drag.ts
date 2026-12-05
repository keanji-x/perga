// Shared pointer capture, rAF coalescing, optional drag slop and reading-place
// preservation, unmount commit, and keyboard stepping for ARIA window splitters
// (e.g. drawer width edges, vertical stack splits, and resizable input wells).

import { useEffectEvent, useLayoutEffect, useRef, type HTMLAttributes, type PointerEvent, type RefObject } from 'react';
import { useState } from '../state/public.ts';
import { withScrollRestoration } from './follow-scroll.ts';
import { capturePaneReadingPlaces, restorePaneReadingPlaces, type PaneReadingPlace, type PaneResizeGroup } from './resize-group.ts';

type Drag<TValue, TAnchor> = {
  pointerId: number;
  startPos: number;
  anchor: TAnchor;
  active: boolean;
  places: readonly PaneReadingPlace[];
  frame: number;
  pending: TValue | undefined;
  settled: TValue | undefined;
  hasSettled: boolean;
};

export function useSplitterDrag<TValue, TAnchor>({
  axis,
  scrollRef,
  group = null,
  disabled = false,
  dragSlopPx = 0,
  stopPropagation = false,
  startDrag,
  valueAt,
  onPreview,
  onCommit,
  onDraggingChange,
  resetValue,
  stepValue,
  toggleValue,
}: Readonly<{
  axis: 'x' | 'y';
  scrollRef?: RefObject<HTMLDivElement | null>;
  group?: PaneResizeGroup | null;
  disabled?: boolean;
  /** Minimum pointer travel (px) before activating drag; prevents jitter from cancelling double-click. */
  dragSlopPx?: number;
  /** Stop mouse/pointer/click propagation so host click-to-focus handlers do not steal interaction. */
  stopPropagation?: boolean;
  /** Capture drag origin on primary pointerdown; return null to ignore the press. */
  startDrag: () => TAnchor | null;
  /** Compute next value from pointer delta (px) and captured origin. */
  valueAt: (anchor: TAnchor, deltaPx: number) => TValue;
  /** Apply preview synchronously (inside scroll restoration when panes are supplied) and return the laid-out value to commit. */
  onPreview: (value: TValue) => TValue;
  onCommit: (value: TValue) => void;
  onDraggingChange?: (dragging: boolean) => void;
  /** Target value for Home key (and double-click when `toggleValue` is omitted). */
  resetValue: () => TValue;
  /** Target value for Arrow step (-1 for ArrowLeft/ArrowUp, +1 for ArrowRight/ArrowDown). */
  stepValue: (direction: -1 | 1) => TValue;
  /** Optional toggle target for double-click and Enter/Space; returning undefined leaves state unchanged. */
  toggleValue?: () => TValue | undefined;
}>): Readonly<{
  dragging: boolean;
  props: Pick<
    HTMLAttributes<HTMLDivElement>,
    | 'onMouseDown'
    | 'onClick'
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
  const previewRef = useRef(onPreview);
  useLayoutEffect(() => { previewRef.current = onPreview; }, [onPreview]);
  const [dragging, setDragging] = useState(false);
  if (disabled && dragging) setDragging(false);

  const settleUnmount = useEffectEvent((hasSettled: boolean, settled: TValue | undefined) => {
    if (hasSettled) onCommit(settled as TValue);
    onDraggingChange?.(false);
  });

  const cancelForDisabled = useEffectEvent(() => {
    onDraggingChange?.(false);
  });

  useLayoutEffect(() => {
    if (!disabled) return;
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
    if (current.active) cancelForDisabled();
  }, [disabled]);

  // Layout cleanup ensures an unmount mid-drag commits on the latest contract before the next paint.
  useLayoutEffect(() => () => {
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
    settleUnmount(current.active && current.hasSettled, current.settled);
  }, []);

  const capturePlaces = (): readonly PaneReadingPlace[] =>
    scrollRef === undefined && group === null
      ? []
      : capturePaneReadingPlaces(scrollRef?.current ?? null, group);

  const previewWithRestoration = (places: readonly PaneReadingPlace[], value: TValue): TValue => {
    if (places.length === 0) return previewRef.current(value);
    return withScrollRestoration(places.map(({ pane }) => pane), () => {
      const laid = previewRef.current(value);
      restorePaneReadingPlaces(places);
      return laid;
    });
  };

  const settle = (value: TValue) => {
    const laid = previewWithRestoration(capturePlaces(), value);
    onCommit(laid);
  };

  const applyPending = () => {
    const current = drag.current;
    if (current === null || !current.active || current.pending === undefined) return;
    const next = current.pending;
    current.pending = undefined;
    current.settled = previewWithRestoration(current.places, next);
    current.hasSettled = true;
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    cancelAnimationFrame(current.frame);
    if (current.active && !disabled) applyPending();
    drag.current = null;
    if (current.active) {
      setDragging(false);
      onDraggingChange?.(false);
      if (current.hasSettled && !disabled) onCommit(current.settled as TValue);
    }
  };

  const decreaseKey = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
  const increaseKey = axis === 'x' ? 'ArrowRight' : 'ArrowDown';

  return {
    dragging: dragging && !disabled,
    props: {
      /* No focus and no text selection from a press: the drag leaves the caret where the reader left it. */
      onMouseDown: (event) => {
        if (disabled) return;
        event.preventDefault();
        if (stopPropagation) event.stopPropagation();
      },
      onClick: stopPropagation ? (event) => { event.stopPropagation(); } : undefined,
      onPointerDown: (event) => {
        if (disabled || event.button !== 0 || drag.current !== null) return;
        const anchor = startDrag();
        if (anchor === null) return;
        event.preventDefault();
        if (stopPropagation) event.stopPropagation();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic test events without an active browser pointer cannot acquire capture.
        }
        const immediate = dragSlopPx <= 0;
        drag.current = {
          pointerId: event.pointerId,
          startPos: axis === 'x' ? event.clientX : event.clientY,
          anchor,
          active: immediate,
          places: capturePlaces(),
          frame: 0,
          pending: undefined,
          settled: undefined,
          hasSettled: false,
        };
        if (immediate) {
          setDragging(true);
          onDraggingChange?.(true);
        }
      },
      onPointerMove: (event) => {
        const current = drag.current;
        if (current === null || event.pointerId !== current.pointerId || disabled) return;
        const pos = axis === 'x' ? event.clientX : event.clientY;
        const delta = pos - current.startPos;
        if (!current.active) {
          if (Math.abs(delta) < dragSlopPx) return;
          current.active = true;
          setDragging(true);
          onDraggingChange?.(true);
        }
        const hadPending = current.pending !== undefined;
        current.pending = valueAt(current.anchor, delta);
        if (!hadPending) current.frame = requestAnimationFrame(applyPending);
      },
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture: endDrag,
      onDoubleClick: (event) => {
        if (stopPropagation) event.stopPropagation();
        if (disabled) return;
        if (toggleValue !== undefined) {
          const next = toggleValue();
          if (next !== undefined) settle(next);
          return;
        }
        settle(resetValue());
      },
      onKeyDown: (event) => {
        if (disabled) return;
        if (toggleValue !== undefined && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          const next = toggleValue();
          if (next !== undefined) settle(next);
          return;
        }
        const direction = event.key === decreaseKey ? -1 : event.key === increaseKey ? 1 : null;
        if (direction === null && event.key !== 'Home') return;
        event.preventDefault();
        settle(direction === null ? resetValue() : stepValue(direction));
      },
    },
  };
}
