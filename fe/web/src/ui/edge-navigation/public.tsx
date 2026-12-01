import { PreviewCard } from '@base-ui/react/preview-card';
import { useCallback, useEffect, useId, useRef } from 'react';
import { useLayer } from '../layer/public.tsx';
import { overlayStyles as overlay, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { useState } from '../state/public.ts';
import { observeResize } from './resize.ts';
import styles from './edge-navigation.module.css';

export type NavigationItem = Readonly<{ id: string; title: string; readExcerpt: () => string; label: string }>;
const RAIL_PREVIEW_MAX = 240;
const RAIL_INK_REACH = 3;
function railPreviewText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= RAIL_PREVIEW_MAX ? line : `${line.slice(0, RAIL_PREVIEW_MAX - 1)}…`;
}

/** Stable rows and one continuous hover interaction. The host owns active-item detection and jumps. */
export function EdgeNavigator({ items, activeId, onSelect, label, className, previewSide = 'before' }: Readonly<{
  items: readonly NavigationItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
  label: string;
  className?: string;
  previewSide?: 'before' | 'after';
}>) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const pointerType = useRef<string | null>(null);
  const dotRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pointerY = useRef<number | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverIntent = useRef<'outside' | 'cold' | 'warm'>('outside');
  const itemKey = items.map(item => item.id).join('\0');
  const [roved, setRoved] = useState<string | null>(null);
  const [previewed, setPreviewed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const surface = useOverlay(open);
  useOverlayLift(open, surface);
  const cancelLeave = useCallback(() => {
    if (leaveTimer.current !== null) clearTimeout(leaveTimer.current);
    leaveTimer.current = null;
  }, []);
  useEffect(() => cancelLeave, [cancelLeave]);
  const closePreview = () => { cancelLeave(); setOpen(false); };
  const leavePreview = () => {
    hoverIntent.current = 'outside';
    if (!open) return;
    cancelLeave();
    leaveTimer.current = setTimeout(closePreview, 120);
  };
  const previewId = useId();
  const nativeRef = useLayer(open);
  const { positioner } = surface;
  const connectPositioner = useCallback((node: HTMLDivElement | null) => {
    positioner.current = node;
    const release = nativeRef(node);
    return () => { release?.(); positioner.current = null; };
  }, [nativeRef, positioner]);
  const sideOffset = useCallback(() => {
    const rail = railRef.current;
    return rail === null ? 0 : parseFloat(getComputedStyle(rail).getPropertyValue('--space-1'));
  }, []);
  const activeIndex = items.findIndex(item => item.id === activeId);
  const rovedIndex = items.findIndex(item => item.id === roved);
  const litStop = Math.max(0, activeIndex);
  const tabStop = rovedIndex < 0 ? litStop : rovedIndex;
  const selectedIndex = items.findIndex(item => item.id === previewed);
  const previewIndex = selectedIndex < 0 ? tabStop : selectedIndex;
  const selected = items[previewIndex];
  // A closed preview does not consume its body; content policy stays with the host.
  const excerpt = open && selected !== undefined ? selected.readExcerpt() : '';
  const litStopRef = useRef(litStop);
  const previewOpenRef = useRef(open);
  litStopRef.current = litStop;
  previewOpenRef.current = open;
  useEffect(() => {
    setRoved(null);
    const track = trackRef.current;
    const focused = document.activeElement;
    if (track === null || focused === null || !track.contains(focused)) return;
    // A dismissed card or a pointer press keeps focus at the control the reader chose.
    if (!previewOpenRef.current || !focused.matches(':focus-visible')) return;
    const stop = dotRefs.current[litStopRef.current];
    if (stop == null || stop === focused) return;
    stop.focus({ preventScroll: true });
    keepInRailView(track, stop);
  }, [activeId]);
  useEffect(() => {
    const track = trackRef.current;
    const show = () => {
      keepInRailView(track, activeIndex < 0 ? null : dotRefs.current[activeIndex]);
    };
    show();
    if (track === null) return;
    return observeResize(track, show);
  }, [activeIndex]);
  useEffect(() => {
    const track = trackRef.current;
    if (track === null) return;
    let painted = new Map<HTMLButtonElement, number>();
    const fine = window.matchMedia('(pointer: fine)');
    let queued: number | null = null;
    const paint = () => {
      queued = null;
      const at = fine.matches ? pointerY.current : null;
      const dots = dotRefs.current;
      // CSS owns a contiguous, uniform row pitch. Read its live geometry once;
      // ink changes only pseudo-elements, so nearby rows retain that same pitch.
      const first = at === null ? undefined : dots[0]?.getBoundingClientRect();
      const next = new Map<HTMLButtonElement, number>();
      if (at !== null && first !== undefined && first.height > 0) {
        const aimed = Math.floor((at - first.top) / first.height);
        const start = Math.max(0, aimed - RAIL_INK_REACH);
        const end = Math.min(dots.length - 1, aimed + RAIL_INK_REACH);
        for (let index = start; index <= end; index++) {
          const dot = dots[index];
          if (dot == null) continue;
          const center = first.top + (index + 0.5) * first.height;
          const near = Math.max(0, 1 - Math.abs(center - at) / (first.height * RAIL_INK_REACH));
          const proximity = Math.round(near * near * (3 - 2 * near) * 1000) / 1000;
          if (proximity > 0) next.set(dot, proximity);
        }
      }
      for (const dot of painted.keys()) {
        if (!next.has(dot)) dot.style.removeProperty('--nc-dot-proximity');
      }
      for (const [dot, proximity] of next) {
        if (painted.get(dot) !== proximity) dot.style.setProperty('--nc-dot-proximity', `${proximity}`);
      }
      painted = next;
    };
    const schedule = () => { if (queued === null) queued = requestAnimationFrame(paint); };
    const reset = () => {
      if (pointerY.current === null) return;
      pointerY.current = null;
      schedule();
    };
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || !fine.matches) { reset(); return; }
      pointerY.current = event.clientY;
      schedule();
    };
    const press = (event: PointerEvent) => { if (event.pointerType === 'touch') reset(); };
    track.addEventListener('pointermove', move, { passive: true });
    track.addEventListener('pointerdown', press, { passive: true });
    track.addEventListener('pointerleave', reset);
    track.addEventListener('pointercancel', reset);
    track.addEventListener('scroll', schedule, { passive: true });
    fine.addEventListener('change', reset);
    const stopResize = observeResize(track, schedule);
    const stopHostResize = track.parentElement === null ? () => {} : observeResize(track.parentElement, schedule);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      track.removeEventListener('pointermove', move);
      track.removeEventListener('pointerdown', press);
      track.removeEventListener('pointerleave', reset);
      track.removeEventListener('pointercancel', reset);
      track.removeEventListener('scroll', schedule);
      fine.removeEventListener('change', reset);
      stopResize();
      stopHostResize();
      window.removeEventListener('resize', schedule);
      if (queued !== null) cancelAnimationFrame(queued);
      for (const dot of painted.keys()) dot.style.removeProperty('--nc-dot-proximity');
    };
  }, [itemKey]);
  const rove = (to: number) => {
    const next = Math.max(0, Math.min(items.length - 1, to));
    setRoved(items[next]?.id ?? null);
    const dot = dotRefs.current[next];
    dot?.focus({ preventScroll: true });
    keepInRailView(trackRef.current, dot);
  };
  return (
    <div ref={railRef} className={`${styles.rail}${className === undefined ? '' : ` ${className}`}`} role="group" aria-label={label}>
      <PreviewCard.Root open={open} onOpenChange={(next, details) => {
        if (!surface.canDismiss(details) || details.reason === 'trigger-focus') return;
        if (details.reason === 'trigger-hover') {
          if (!next || hoverIntent.current !== 'cold') return;
          hoverIntent.current = 'warm';
        }
        if (next) setOpen(true); else closePreview();
      }}>
        <PreviewCard.Trigger delay={180} ref={surface.setTrigger} render={<div
          className={styles.railTrack} data-nc-rail-track="" ref={trackRef}
          onPointerEnter={event => {
            cancelLeave();
            hoverIntent.current = event.pointerType === 'touch' ? 'outside' : open ? 'warm' : 'cold';
          }}
          onPointerLeave={leavePreview}
          onPointerDown={event => {
            pointerType.current = event.pointerType;
            if (event.pointerType === 'touch') hoverIntent.current = 'outside';
          }}
          onPointerUp={() => { pointerType.current = null; }}
          onPointerCancel={() => { pointerType.current = null; hoverIntent.current = 'outside'; closePreview(); }}
          onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) closePreview(); }}
        >
        {items.map((item, index) => (
          <button key={item.id} type="button"
            ref={node => {
              dotRefs.current[index] = node;
              while (dotRefs.current.length > 0 && dotRefs.current.at(-1) === null) dotRefs.current.length -= 1;
            }}
            className={`${styles.railDot} ${item.id === activeId ? styles.railDotActive : ''}`}
            aria-label={item.label}
            aria-describedby={open && item.id === selected?.id ? previewId : undefined}
            tabIndex={index === tabStop ? 0 : -1}
            {...(item.id === activeId ? { 'aria-current': true as const } : {})}
            onPointerEnter={event => {
              if (event.pointerType === 'touch') return;
              setPreviewed(item.id);
              if (open) hoverIntent.current = 'warm';
              // A selection or Escape dismisses the card, not the ongoing rail interaction.
              if (hoverIntent.current === 'warm') setOpen(true);
            }}
            onFocus={() => {
              setRoved(item.id);
              setPreviewed(item.id);
              if (pointerType.current !== 'touch') setOpen(true);
            }}
            onKeyDown={event => {
              const move = ARROW_MOVES[event.key];
              if (move === undefined) return;
              event.preventDefault();
              rove(move(index, items.length));
            }}
            onClick={() => {
              // Also warm a fast pointer selection that cancelled the first-entry timer.
              if (hoverIntent.current !== 'outside') hoverIntent.current = 'warm';
              closePreview();
              onSelect(item.id);
            }}
          />
        ))}
        </div>} />
        {selected !== undefined && <PreviewCard.Portal container={railRef}>
          <PreviewCard.Positioner ref={connectPositioner} positionMethod="fixed" anchor={dotRefs.current[previewIndex]}
            popover="manual" role="group" sideOffset={sideOffset}
            side={previewSide === 'after' ? 'inline-end' : 'inline-start'} className={`${overlay.positioner} ${styles.previewPositioner}`}>
            <PreviewCard.Popup ref={surface.setPopup} id={previewId} inert={!open} className={`${overlay.paper} ${styles.railPreview}`}
              onPointerEnter={cancelLeave} onPointerLeave={leavePreview}>
              <div data-nc-rail-preview={open ? "" : undefined}>
                <div className={styles.previewTitle}>{railPreviewText(selected.title)}</div>
                {excerpt.trim() !== '' && <p className={styles.previewExcerpt}>{railPreviewText(excerpt)}</p>}
              </div>
            </PreviewCard.Popup>
          </PreviewCard.Positioner>
        </PreviewCard.Portal>}
      </PreviewCard.Root>
    </div>
  );
}
const ARROW_MOVES: Readonly<Record<string, ((from: number, count: number) => number) | undefined>> =
  Object.freeze({
    ArrowDown: (from: number) => from + 1,
    ArrowUp: (from: number) => from - 1,
    Home: () => 0,
    End: (_from: number, count: number) => count - 1,
  });
function keepInRailView(track: HTMLElement | null, dot: HTMLElement | null | undefined): void {
  if (track === null || dot == null) return;
  const dotBox = dot.getBoundingClientRect();
  const trackBox = track.getBoundingClientRect();
  if (dotBox.top < trackBox.top) track.scrollTop += dotBox.top - trackBox.top;
  else if (dotBox.bottom > trackBox.bottom) track.scrollTop += dotBox.bottom - trackBox.bottom;
}
