import { DRAWER_REGISTER_EVENT, type DrawerRegistration } from '../../ui/drawer/reading-host.tsx';
// The conversation drawer's dragged width. It is a fact about the main region, not
// about the card: `--conversation-span` on `.main` also sizes the covered panel track,
// the report measure and the rail preview, so the shell owns the value and `ui/drawer`
// only reports where its edge went. The stylesheet applies it while a resizable drawer
// is open (`data-nc-drawer-resizable`), so a source card on its own keeps the default.
// The routes reach the contract through `useConversationDrawerResize` in `./public.tsx`.

import { useCallback, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';

import { playSpring } from '../../ui/motion/spring.ts';
import { createPlaybackTarget } from '../../ui/motion/target.ts';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import type { DrawerResize } from '../../ui/drawer/public.tsx';
import { useUiPreference, useUiPreferencesStore } from '../providers/ui-preferences.tsx';

const WIDTH_PROPERTY = '--nc-drawer-width';

export function useDrawerWidthHost(routeKey = '') {
  const preferences = useUiPreferencesStore();
  const width = useUiPreference(p => p.drawerWidth());
  const mainRef = useRef<HTMLElement | null>(null);
  const compact = useCompactViewport();
  const snap = useRef<() => void>(() => {});
  const attachMain = useCallback((node: HTMLElement | null) => {
    mainRef.current = node;
    if (node === null) return;
    const playback = createPlaybackTarget<number>();
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    // The same markers drive CSS, including children mounted before this ref attached.
    const target = () => Number(node.querySelector('[data-nc-drawer-open]') !== null);
    let current = target();
    let settled = current;
    const reset = () => {
      playback.cancel();
      settled = current = target();
    };
    snap.current = reset;
    const register = (event: Event) => {
      event.stopPropagation();
      // Coalesce cleanup + acquisition and let the route layout effect snap first.
      const initial = (event as CustomEvent<DrawerRegistration>).detail.settled;
      queueMicrotask(() => {
        if (mainRef.current !== node) return;
        if (initial || reduced.matches || compact) return reset();
        const next = target();
        if (next === current) return;
        current = next;
        const from = playback.sample() ?? { value: settled, velocity: 0 };
        playback.cancel();
        playback.replace(playSpring([node], from.value, next, from.velocity,
          value => ({ '--nc-panel-open': value })), () => { settled = next; });
      });
    };
    node.addEventListener(DRAWER_REGISTER_EVENT, register);
    reduced.addEventListener('change', reset);
    return () => {
      playback.cancel();
      node.removeEventListener(DRAWER_REGISTER_EVENT, register);
      reduced.removeEventListener('change', reset);
      mainRef.current = null;
    };
  }, [compact]);
  useLayoutEffect(() => { snap.current(); }, [routeKey]);
  /* A drag writes the property straight onto `.main` once a frame, so the whole route is not re-rendered at pointer rate. React only rewrites a style property whose value changed, so the stored value never fights a drag in progress; a commit writes both. */
  const resize = useMemo<DrawerResize>(() => {
    const preview = (rem: number | null) => {
      const main = mainRef.current;
      if (main === null) return;
      if (rem === null) main.style.removeProperty(WIDTH_PROPERTY);
      else main.style.setProperty(WIDTH_PROPERTY, `${rem}rem`);
    };
    return {
      onPreview: preview,
      onCommit: (rem) => { preview(rem); preferences.setDrawerWidth(rem); },
    };
  }, [preferences]);
  const style = width === null ? undefined : { [WIDTH_PROPERTY]: `${width}rem` } as CSSProperties;
  return { mainRef: attachMain, style, resize };
}
