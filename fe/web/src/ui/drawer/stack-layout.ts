// Shared vertical stack layout and spring choreography for the two-sheet desktop drawer column.
// Handles 1<->2 splits and 2->1 vertical collapse on Perga's single spring clock.

import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { playTrajectory, springTrajectory } from '../motion/spring.ts';
import { createPlaybackTarget } from '../motion/target.ts';
import { useState } from '../state/public.ts';
import { withScrollRestoration } from './follow-scroll.ts';
import { capturePaneReadingPlaces, restorePaneReadingPlaces, type PaneResizeGroup } from './resize-group.ts';

export type StackMode = 'closed' | 'primary-only' | 'companion-only' | 'split';

type RowTuple = Readonly<{
  primary: number;
  gap: number;
  companion: number;
  primaryOpacity: number;
  companionOpacity: number;
}>;

const DEFAULT_GAP_PX = 8;

function readPx(element: HTMLElement, property: string, fallback: number): number {
  const value = Number.parseFloat(getComputedStyle(element).getPropertyValue(property));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function tupleFor(mode: StackMode, height: number, gap: number, ratio: number): RowTuple {
  if (mode === 'primary-only') {
    return { primary: height, gap: 0, companion: 0, primaryOpacity: 1, companionOpacity: 0 };
  }
  if (mode === 'companion-only') {
    return { primary: 0, gap: 0, companion: height, primaryOpacity: 0, companionOpacity: 1 };
  }
  const available = Math.max(0, height - gap);
  const primary = available * ratio;
  return { primary, gap, companion: available - primary, primaryOpacity: 1, companionOpacity: 1 };
}

function interpolateTuple(from: RowTuple, to: RowTuple, progress: number): RowTuple {
  const lerp = (a: number, b: number) => Math.max(0, a + (b - a) * progress);
  const clampOpacity = (a: number, b: number) => Math.max(0, Math.min(1, a + (b - a) * progress));
  return {
    primary: lerp(from.primary, to.primary),
    gap: lerp(from.gap, to.gap),
    companion: lerp(from.companion, to.companion),
    primaryOpacity: clampOpacity(from.primaryOpacity, to.primaryOpacity),
    companionOpacity: clampOpacity(from.companionOpacity, to.companionOpacity),
  };
}

export function staticGridRows(mode: StackMode, ratio: number): string | undefined {
  if (mode === 'primary-only') return 'minmax(0, 1fr) 0px 0px';
  if (mode === 'companion-only') return '0px 0px minmax(0, 1fr)';
  if (mode === 'split') return `minmax(0, ${ratio}fr) var(--sheet-gap) minmax(0, ${1 - ratio}fr)`;
  return undefined;
}

export function useStackVerticalMotion({
  enabled,
  mode,
  ratio,
  hostRef,
  primaryCellRef,
  companionCellRef,
  scrollRef,
  resizeGroup,
}: {
  enabled: boolean;
  mode: StackMode;
  ratio: number;
  hostRef: RefObject<HTMLDivElement | null>;
  primaryCellRef: RefObject<HTMLDivElement | null>;
  companionCellRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  resizeGroup: PaneResizeGroup | null;
}) {
  const [animating, setAnimating] = useState(false);
  const [verticalClosing, setVerticalClosing] = useState<'primary' | 'companion' | null>(null);
  const prevModeRef = useRef<StackMode>(mode);
  const prevRatioRef = useRef(ratio);
  const playbackRef = useRef(createPlaybackTarget<RowTuple>());

  const finishTransition = useCallback(() => {
    setAnimating(false);
    setVerticalClosing(null);
  }, [setAnimating, setVerticalClosing]);

  const cancel = useCallback(() => {
    playbackRef.current.cancel();
    finishTransition();
  }, [finishTransition]);

  useLayoutEffect(() => {
    const previousMode = prevModeRef.current;
    const previousRatio = prevRatioRef.current;
    prevModeRef.current = mode;
    prevRatioRef.current = ratio;

    // Horizontal 0<->1 transitions are owned by useSurfacePresence, never vertical grid motion.
    if (!enabled || previousMode === mode || previousMode === 'closed' || mode === 'closed') {
      if (!enabled || mode === 'closed' || previousRatio !== ratio) {
        playbackRef.current.cancel();
        finishTransition();
      }
      return;
    }

    const host = hostRef.current;
    const primaryCell = primaryCellRef.current;
    const companionCell = companionCellRef.current;
    const reduced = typeof window === 'undefined'
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    const height = host?.clientHeight ?? 0;

    if (reduced || host === null || primaryCell === null || companionCell === null || height <= 0) {
      playbackRef.current.cancel();
      finishTransition();
      return;
    }

    const gap = readPx(host, '--sheet-gap', DEFAULT_GAP_PX);
    const sampled = playbackRef.current.sample();
    const fromTuple = sampled?.value ?? tupleFor(previousMode, height, gap, previousRatio);
    const toTuple = tupleFor(mode, height, gap, ratio);

    const closingTarget: 'primary' | 'companion' | null =
      mode === 'companion-only' && previousMode !== 'companion-only' ? 'primary'
      : mode === 'primary-only' && previousMode !== 'primary-only' ? 'companion'
      : null;

    setVerticalClosing(closingTarget);
    setAnimating(true);

    const places = capturePaneReadingPlaces(scrollRef.current, resizeGroup);
    const stopAtTarget = toTuple.primary === 0 || toTuple.companion === 0;
    const scalar = springTrajectory(0, 1, 0, { stopAtTarget });

    const playback = playTrajectory<RowTuple>(
      [host, primaryCell, companionCell],
      {
        duration: scalar.duration,
        scaleVelocity: (value) => value,
        sample: (time) => {
          const step = scalar.sample(Math.min(time, scalar.duration));
          const value = interpolateTuple(fromTuple, toTuple, step.value);
          return { value, velocity: value };
        },
      },
      (state, index) => {
        if (index === 0) {
          return { gridTemplateRows: `${state.primary}px ${state.gap}px ${state.companion}px` };
        }
        return { opacity: index === 1 ? state.primaryOpacity : state.companionOpacity };
      },
    );

    playbackRef.current.replace(playback, () => {
      withScrollRestoration(places.map(({ pane }) => pane), () => {
        restorePaneReadingPlaces(places);
      });
      finishTransition();
    });
  }, [enabled, mode, ratio, hostRef, primaryCellRef, companionCellRef, scrollRef, resizeGroup, finishTransition, setAnimating, setVerticalClosing]);

  useLayoutEffect(() => () => {
    playbackRef.current.cancel();
  }, []);

  return { animating, verticalClosing, cancel };
}
