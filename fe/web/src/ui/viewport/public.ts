export { useVisibleViewport, type VisibleViewport } from './visible.ts';
/** The one place the application asks "is this a compact viewport?"; `architecture/single-viewport-source` makes calling `matchMedia` with a static width query elsewhere a lint error. */

import { useEffect } from 'react';

import { RAIL_COLLAPSE_QUERY } from '../../styles/breakpoints.ts';
import { useState } from '../state/public.ts';

const COARSE_POINTER_QUERY = '(pointer: coarse)';

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => globalThis.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const media = globalThis.matchMedia?.(query);
    if (media === undefined) return;
    // Sync once inside the effect as well: the media state can change between the
    // initialiser running and the listener being attached.
    const sync = () => setMatches(media.matches);
    sync();
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, [query, setMatches]);
  return matches;
}

/** `true` below the one breakpoint. The initialiser reads the media list so a compact first paint is compact; `matchMedia?.` because test environments and SSR have none. */
export function useCompactViewport(): boolean {
  return useMediaQuery(RAIL_COLLAPSE_QUERY);
}

/** `true` when the primary pointer is coarse (touch). Keeps desktop-only affordances quiet on touch devices. */
export function useCoarsePointer(): boolean {
  return useMediaQuery(COARSE_POINTER_QUERY);
}
