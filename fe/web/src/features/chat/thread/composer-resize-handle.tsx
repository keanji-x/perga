// Top-edge vertical splitter for desktop ChatComposer. Reuses `ui/drawer`'s
// shared `useSplitterDrag` engine and `ReadingHostPorts` geometry instead of
// duplicating pointer/rAF/keyboard logic or probing host DOM across layers.

import { useCallback, useEffect, useEffectEvent, type RefObject } from 'react';
import { measureReadingHostFrame, readingHostAround } from '../../../ui/drawer/reading-host.tsx';
import { useSplitterDrag } from '../../../ui/drawer/use-splitter-drag.ts';
import { subscribeRetainedPortalMove } from '../../../ui/retained-portal/public.tsx';
import { useState } from '../../../ui/state/public.ts';

/** Matches `ComposerInput`'s `--type-ui-line` (`1.25rem` = 20px) line box. */
const COMPOSER_LINE_HEIGHT_PX = 20;
const MIN_EDITOR_FLOOR_PX = 32;
const MIN_MANUAL_HEIGHT_PX = COMPOSER_LINE_HEIGHT_PX * 3;
const RESET_THRESHOLD_PX = COMPOSER_LINE_HEIGHT_PX * 2;
const KEY_STEP_PX = COMPOSER_LINE_HEIGHT_PX * 2;
const DRAG_SLOP_PX = 3;
const HOST_TRANSCRIPT_RESERVE_PX = 72;
const FALLBACK_HOST_RESERVE_PX = 120;
const EXPAND_MAX_PX = 600;
const EXPAND_MIN_GAIN_PX = COMPOSER_LINE_HEIGHT_PX * 4;
const HOST_MAX_HEIGHT_VAR = '--nc-composer-host-max-h';

type Bounds = Readonly<{ minPx: number; maxPx: number; nowPx: number; hostCapPx: number | null }>;

function readEditorHeight(input: HTMLElement | null): number {
  const editor = input?.querySelector<HTMLElement>('[data-nc-composer-editor]') ?? input;
  const height = editor?.getBoundingClientRect().height ?? 0;
  return height > 0 ? Math.round(height) : MIN_MANUAL_HEIGHT_PX;
}

function computeBounds(composer: HTMLElement | null, input: HTMLElement | null): Bounds {
  const editor = input?.querySelector<HTMLElement>('[data-nc-composer-editor]') ?? null;
  const computedMin = editor !== null ? Number.parseFloat(getComputedStyle(editor).minBlockSize) || 0 : 0;
  const desiredMin = Math.max(MIN_MANUAL_HEIGHT_PX, Math.ceil(computedMin));

  const inputHeight = readEditorHeight(input);
  const composerHeight = composer?.getBoundingClientRect().height ?? 0;
  const composerChrome = composerHeight > inputHeight ? Math.max(48, Math.round(composerHeight - inputHeight)) : 64;
  const hostFrame = measureReadingHostFrame(readingHostAround(composer), composer);

  let maxPx: number;
  if (hostFrame !== null) {
    const strictFit = Math.max(MIN_EDITOR_FLOOR_PX, Math.floor(hostFrame.height - hostFrame.reservedAbove - composerChrome));
    const comfortableMax = Math.round(strictFit - HOST_TRANSCRIPT_RESERVE_PX);
    const preferredMax = Math.min(Math.round(hostFrame.height * 0.65), Math.max(MIN_EDITOR_FLOOR_PX, comfortableMax));
    maxPx = Math.min(strictFit, preferredMax);
  } else {
    const availableForInput = Math.max(
      MIN_EDITOR_FLOOR_PX,
      Math.round(window.innerHeight - composerChrome - FALLBACK_HOST_RESERVE_PX),
    );
    maxPx = Math.max(MIN_EDITOR_FLOOR_PX, Math.min(Math.round(window.innerHeight * 0.65), availableForInput));
  }

  const minPx = Math.min(maxPx, desiredMin);
  const nowPx = Math.min(maxPx, Math.max(minPx, inputHeight));
  return { minPx, maxPx, nowPx, hostCapPx: hostFrame !== null ? maxPx : null };
}

function syncHostCap(composer: HTMLElement | null, hostCapPx: number | null) {
  if (composer === null) return;
  const next = hostCapPx === null ? '' : `${hostCapPx}px`;
  if (composer.style.getPropertyValue(HOST_MAX_HEIGHT_VAR) === next) return;
  if (next === '') composer.style.removeProperty(HOST_MAX_HEIGHT_VAR);
  else composer.style.setProperty(HOST_MAX_HEIGHT_VAR, next);
}

function clampHeight(rawPx: number, { minPx, maxPx }: Bounds): number | null {
  const resetAt = Math.max(RESET_THRESHOLD_PX, minPx - COMPOSER_LINE_HEIGHT_PX);
  if (rawPx <= resetAt) return null;
  return Math.round(Math.min(maxPx, Math.max(minPx, rawPx)));
}

export function ComposerResizeHandle({
  composerRef,
  inputRef,
  manualHeightPx,
  disabled = false,
  onHeightChange,
  onLayoutChange,
  className,
}: Readonly<{
  composerRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLDivElement | null>;
  manualHeightPx: number | null;
  disabled?: boolean;
  onHeightChange: (nextPx: number | null) => void;
  onLayoutChange?: () => void;
  className: string;
}>) {
  const [ariaBounds, setAriaBounds] = useState<Bounds>({
    minPx: MIN_MANUAL_HEIGHT_PX,
    maxPx: EXPAND_MAX_PX,
    nowPx: MIN_MANUAL_HEIGHT_PX,
    hostCapPx: null,
  });

  const syncBounds = useCallback(() => {
    const composer = composerRef.current;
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
    onLayoutChange?.();
    return next;
  }, [composerRef, inputRef, onLayoutChange, setAriaBounds]);

  const onObservedResize = useEffectEvent(() => {
    syncBounds();
  });

  // Bind one ResizeObserver to the editor, composer shell, and owning reading host;
  // re-bind only when the component mounts or RetainedPortal moves it to a new destination slot.
  useEffect(() => {
    const composer = composerRef.current;
    const input = inputRef.current;
    const editor = input?.querySelector<HTMLElement>('[data-nc-composer-editor]') ?? input;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { onObservedResize(); });
    const bindHost = () => {
      if (observer !== null) {
        observer.disconnect();
        const hostPorts = readingHostAround(composer);
        const hostSurface = hostPorts?.surface?.current ?? null;
        const hostScroll = hostPorts?.scroll?.current ?? null;
        if (editor !== null) observer.observe(editor);
        if (composer !== null) observer.observe(composer);
        if (hostSurface !== null) observer.observe(hostSurface);
        if (hostScroll !== null) observer.observe(hostScroll);
      }
      onObservedResize();
    };
    const onWindowResize = () => { onObservedResize(); };
    bindHost();
    const unsubscribePortal = subscribeRetainedPortalMove(composer, bindHost);
    window.addEventListener('resize', onWindowResize, { passive: true });
    return () => {
      unsubscribePortal();
      observer?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      composer?.style.removeProperty(HOST_MAX_HEIGHT_VAR);
    };
  }, [composerRef, inputRef]);

  const { dragging, props } = useSplitterDrag<number | null, Readonly<{ startPx: number; bounds: Bounds }>>({
    axis: 'y',
    disabled,
    dragSlopPx: DRAG_SLOP_PX,
    stopPropagation: true,
    startDrag: () => ({
      bounds: syncBounds(),
      startPx: readEditorHeight(inputRef.current),
    }),
    valueAt: ({ startPx, bounds }, deltaY) => clampHeight(startPx - deltaY, bounds),
    onPreview: (next) => {
      onHeightChange(next);
      return next;
    },
    onCommit: onHeightChange,
    resetValue: () => null,
    stepValue: (direction) => {
      const bounds = syncBounds();
      const currentPx = readEditorHeight(inputRef.current);
      return clampHeight(currentPx + (direction === -1 ? KEY_STEP_PX : -KEY_STEP_PX), bounds);
    },
    toggleValue: () => {
      const bounds = syncBounds();
      if (manualHeightPx !== null) return null;
      const currentPx = readEditorHeight(inputRef.current);
      if (currentPx >= bounds.maxPx - 2) return undefined;
      const desired = Math.min(EXPAND_MAX_PX, Math.max(currentPx + EXPAND_MIN_GAIN_PX, Math.round(bounds.maxPx * 0.85)));
      return Math.round(Math.min(bounds.maxPx, Math.max(bounds.minPx, desired)));
    },
  });

  const valueNow = manualHeightPx !== null
    ? Math.min(ariaBounds.maxPx, Math.max(ariaBounds.minPx, manualHeightPx))
    : ariaBounds.nowPx;
  const canExpand = manualHeightPx === null && valueNow < ariaBounds.maxPx - 2;
  const title = manualHeightPx !== null
    ? 'Drag to resize · double-click to reset'
    : canExpand
      ? 'Drag to resize · double-click to expand'
      : 'Drag to resize';

  return (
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
      title={title}
      data-nc-composer-resize=""
      data-nc-resizing={dragging ? '' : undefined}
      {...props}
    />
  );
}
