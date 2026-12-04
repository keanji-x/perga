// Top-edge vertical splitter for desktop ChatComposer. Direct pointer tracking
// follows the same restrained edge-handle contract as `ui/drawer/resize-edge.tsx`:
// invisible at rest until hovered, overflowed, or resized; never steals caret focus.

import { useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { useState } from '../../../ui/state/public.ts';

/** Matches `ComposerInput`'s `--type-ui-line` (`1.25rem` = 20px) line box. */
export const COMPOSER_LINE_HEIGHT_PX = 20;
const MIN_EDITOR_FLOOR_PX = 32;
const MIN_MANUAL_HEIGHT_PX = COMPOSER_LINE_HEIGHT_PX * 3;
const RESET_THRESHOLD_PX = COMPOSER_LINE_HEIGHT_PX * 2;
const KEY_STEP_PX = COMPOSER_LINE_HEIGHT_PX * 2;
const DRAG_SLOP_PX = 3;
const HOST_TRANSCRIPT_RESERVE_PX = 72;
const FALLBACK_HOST_RESERVE_PX = 120;
const EXPAND_MAX_PX = 600;
const EXPAND_MIN_GAIN_PX = COMPOSER_LINE_HEIGHT_PX * 4;
const HOST_SELECTOR = '[data-nc-drawer], [data-nc-embedded-reading]';
const HOST_MAX_HEIGHT_VAR = '--nc-composer-host-max-h';

type Bounds = Readonly<{ minPx: number; maxPx: number; nowPx: number; hostCapPx: number | null }>;

function readMeasuredInputHeight(input: HTMLElement | null): number {
  const editor = input?.querySelector<HTMLElement>('[data-nc-composer-editor]') ?? input;
  const height = editor?.getBoundingClientRect().height ?? 0;
  return height > 0 ? Math.round(height) : MIN_MANUAL_HEIGHT_PX;
}

function resolveHost(composer: HTMLElement | null): HTMLElement | null {
  return composer?.closest<HTMLElement>(HOST_SELECTOR) ?? null;
}

function computeBounds(composer: HTMLElement | null, input: HTMLElement | null): Bounds {
  const editable = input?.querySelector<HTMLElement>('[data-nc-composer-editor]') ?? null;
  const computedMin = editable !== null ? Number.parseFloat(getComputedStyle(editable).minBlockSize) || 0 : 0;
  const desiredMin = Math.max(MIN_MANUAL_HEIGHT_PX, Math.ceil(computedMin));

  const host = resolveHost(composer);
  const hostRect = host?.getBoundingClientRect() ?? null;
  const hasMeasuredHost = hostRect !== null && hostRect.height > 0;
  const hostHeight = hasMeasuredHost ? hostRect.height : window.innerHeight;
  const inputHeight = readMeasuredInputHeight(input);
  const composerRect = composer?.getBoundingClientRect() ?? null;
  const composerHeight = composerRect?.height ?? 0;
  const composerChrome = composerHeight > inputHeight ? Math.max(48, Math.round(composerHeight - inputHeight)) : 64;

  let maxPx: number;
  if (hasMeasuredHost && host !== null) {
    const scrollEl = host.querySelector<HTMLElement>('[data-nc-drawer-scroll]');
    const headerHeight = scrollEl !== null
      ? Math.max(0, Math.round(scrollEl.getBoundingClientRect().top - hostRect.top))
      : 0;
    let footerEl = composer?.parentElement ?? null;
    while (footerEl !== null && footerEl !== host && getComputedStyle(footerEl).display === 'contents') {
      footerEl = footerEl.parentElement;
    }
    const footerRect = footerEl !== null && footerEl !== host ? footerEl.getBoundingClientRect() : null;
    const footerLeading = composerRect !== null && footerRect !== null && footerRect.height > 0
      ? Math.max(0, Math.round(composerRect.top - footerRect.top))
      : 0;
    const strictFit = Math.max(MIN_EDITOR_FLOOR_PX, Math.floor(hostHeight - headerHeight - footerLeading - composerChrome));
    const comfortableMax = Math.round(strictFit - HOST_TRANSCRIPT_RESERVE_PX);
    const preferredMax = Math.min(Math.round(hostHeight * 0.65), Math.max(MIN_EDITOR_FLOOR_PX, comfortableMax));
    maxPx = Math.min(strictFit, preferredMax);
  } else {
    const availableForInput = Math.max(
      MIN_EDITOR_FLOOR_PX,
      Math.round(hostHeight - composerChrome - FALLBACK_HOST_RESERVE_PX),
    );
    maxPx = Math.max(MIN_EDITOR_FLOOR_PX, Math.min(Math.round(hostHeight * 0.65), availableForInput));
  }

  const minPx = Math.min(maxPx, desiredMin);
  const nowPx = Math.min(maxPx, Math.max(minPx, inputHeight));
  return { minPx, maxPx, nowPx, hostCapPx: hasMeasuredHost ? maxPx : null };
}

function syncHostCap(composer: HTMLElement | null, hostCapPx: number | null) {
  if (composer === null) return;
  if (hostCapPx === null) composer.style.removeProperty(HOST_MAX_HEIGHT_VAR);
  else composer.style.setProperty(HOST_MAX_HEIGHT_VAR, `${hostCapPx}px`);
}

type Drag = {
  pointerId: number;
  startY: number;
  startPx: number;
  active: boolean;
  frame: number;
  pending: number | null;
};

export function ComposerResizeHandle({
  composerRef,
  inputRef,
  manualHeightPx,
  disabled = false,
  onHeightChange,
  className,
}: Readonly<{
  composerRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLDivElement | null>;
  manualHeightPx: number | null;
  disabled?: boolean;
  onHeightChange: (nextPx: number | null) => void;
  className: string;
}>) {
  const drag = useRef<Drag | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedHostRef = useRef<HTMLElement | null>(null);
  const [dragging, setDragging] = useState(false);
  if (disabled && dragging) setDragging(false);
  const [ariaBounds, setAriaBounds] = useState<Bounds>({
    minPx: MIN_MANUAL_HEIGHT_PX,
    maxPx: EXPAND_MAX_PX,
    nowPx: MIN_MANUAL_HEIGHT_PX,
    hostCapPx: null,
  });
  const latestOnHeightChange = useRef(onHeightChange);
  const latestDisabled = useRef(disabled);
  useLayoutEffect(() => {
    latestOnHeightChange.current = onHeightChange;
    latestDisabled.current = disabled;
  });

  const syncObservedHostAndBounds = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    syncObservedHostAndBounds.current = () => {
      const composer = composerRef.current;
      const observer = observerRef.current;
      if (observer !== null) {
        const nextHost = resolveHost(composer);
        if (nextHost !== observedHostRef.current) {
          if (observedHostRef.current !== null) observer.unobserve(observedHostRef.current);
          if (nextHost !== null) observer.observe(nextHost);
          observedHostRef.current = nextHost;
        }
      }
      const next = computeBounds(composer, inputRef.current);
      syncHostCap(composer, next.hostCapPx);
      setAriaBounds(previous =>
        previous.minPx === next.minPx
        && previous.maxPx === next.maxPx
        && previous.nowPx === next.nowPx
        && previous.hostCapPx === next.hostCapPx
          ? previous
          : next,
      );
    };
  });

  useEffect(() => {
    const composer = composerRef.current;
    const input = inputRef.current;
    const onResize = () => { syncObservedHostAndBounds.current(); };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize);
    observerRef.current = observer;
    observedHostRef.current = null;
    if (observer !== null && input !== null) observer.observe(input);
    onResize();
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      observer?.disconnect();
      observerRef.current = null;
      observedHostRef.current = null;
      window.removeEventListener('resize', onResize);
      composer?.style.removeProperty(HOST_MAX_HEIGHT_VAR);
    };
  }, [composerRef, inputRef]);

  // Re-check host binding after commits (RetainedPortal moves the composer in parent useLayoutEffect).
  useEffect(() => {
    syncObservedHostAndBounds.current();
  });

  useLayoutEffect(() => {
    if (!disabled) return;
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
  }, [disabled]);

  useLayoutEffect(() => () => {
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    cancelAnimationFrame(current.frame);
  }, []);

  const commitRaw = (rawPx: number) => {
    if (latestDisabled.current) return;
    syncObservedHostAndBounds.current();
    const { minPx, maxPx } = computeBounds(composerRef.current, inputRef.current);
    const resetAt = Math.max(RESET_THRESHOLD_PX, minPx - COMPOSER_LINE_HEIGHT_PX);
    if (rawPx <= resetAt) {
      latestOnHeightChange.current(null);
      return;
    }
    latestOnHeightChange.current(Math.round(Math.min(maxPx, Math.max(minPx, rawPx))));
  };

  const applyPending = () => {
    const current = drag.current;
    if (current === null || !current.active || current.pending === null) return;
    const raw = current.pending;
    current.pending = null;
    commitRaw(raw);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    cancelAnimationFrame(current.frame);
    if (current.active && !latestDisabled.current) applyPending();
    drag.current = null;
    setDragging(false);
  };

  const toggleExpand = () => {
    if (disabled) return;
    syncObservedHostAndBounds.current();
    if (manualHeightPx !== null) {
      onHeightChange(null);
      return;
    }
    const { minPx, maxPx } = computeBounds(composerRef.current, inputRef.current);
    const currentPx = readMeasuredInputHeight(inputRef.current);
    if (currentPx >= maxPx - 2) return;
    const desired = Math.min(EXPAND_MAX_PX, Math.max(currentPx + EXPAND_MIN_GAIN_PX, Math.round(maxPx * 0.85)));
    onHeightChange(Math.round(Math.min(maxPx, Math.max(minPx, desired))));
  };

  const valueNow = manualHeightPx !== null
    ? Math.min(ariaBounds.maxPx, Math.max(ariaBounds.minPx, manualHeightPx))
    : ariaBounds.nowPx;

  return (
    /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- a focusable separator is ARIA's window splitter, an operable widget; the plugin classes every separator as static. */
    <div
      className={className}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize message input"
      aria-valuemin={ariaBounds.minPx}
      aria-valuemax={ariaBounds.maxPx}
      aria-valuenow={valueNow}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? -1 : 0}
      title={manualHeightPx !== null ? 'Drag to resize · double-click to reset' : 'Drag to resize · double-click to expand'}
      data-nc-composer-resize=""
      data-nc-resizing={dragging && !disabled ? '' : undefined}
      /* Keep caret focus in the message field while dragging the top edge. */
      onMouseDown={(event) => {
        if (disabled) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => { event.stopPropagation(); }}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0 || drag.current !== null) return;
        event.preventDefault();
        event.stopPropagation();
        syncObservedHostAndBounds.current();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic events without an active browser pointer cannot acquire capture.
        }
        drag.current = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startPx: readMeasuredInputHeight(inputRef.current),
          active: false,
          frame: 0,
          pending: null,
        };
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (current === null || event.pointerId !== current.pointerId || disabled) return;
        const delta = current.startY - event.clientY;
        if (!current.active) {
          if (Math.abs(delta) < DRAG_SLOP_PX) return;
          current.active = true;
          setDragging(true);
        }
        const pending = current.pending;
        current.pending = current.startPx + delta;
        if (pending === null) current.frame = requestAnimationFrame(applyPending);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={(event) => {
        event.stopPropagation();
        toggleExpand();
      }}
      onKeyDown={(event) => {
        if (disabled) return;
        const currentPx = readMeasuredInputHeight(inputRef.current);
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          commitRaw(currentPx + KEY_STEP_PX);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          commitRaw(currentPx - KEY_STEP_PX);
        } else if (event.key === 'Home') {
          event.preventDefault();
          onHeightChange(null);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleExpand();
        }
      }}
    />
  );
}
