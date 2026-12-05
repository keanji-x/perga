import { DRAWER_REGISTER_EVENT, type DrawerRegistration, useReadingHostRef } from './reading-host.tsx';
import { LayerDismissal } from '../dialog/public.tsx';
import { CardFrame } from '../card-frame/public.tsx';
// The conversation drawer. It overlays the panel column rather than squeezing the main column, and is deliberately not modal: no focus trap, no inert background. Escape closes it.

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { LayerDepthProvider } from '../layer/public.tsx';

import { DrawerHeader, type DrawerTitleDialogAction } from './header.tsx';
import { MobileHeader } from '../mobile-header/public.tsx';
import { useState } from '../state/public.ts';
import { useCompactViewport } from '../viewport/public.ts';
import styles from './drawer.module.css';
import { useSurfacePresence } from '../motion/surface-presence.ts';
import { readSurfaceFrame } from '../motion/geometry.ts';
import type { PaneResizeGroup } from './resize-group.ts';
import { ResizeEdge, type DrawerResize } from './resize-edge.tsx';
import { SplitEdge } from './split-edge.tsx';
import { staticGridRows, useStackVerticalMotion, type StackMode } from './stack-layout.ts';

export type { DrawerResize } from './resize-edge.tsx';

export type DrawerCompanionSlot = Readonly<{
  /** True while the vertical stack spring or split drag is actively resizing panes (freezes xterm PTY resize). */
  animating: boolean;
  /** True while the companion surface should remain painted (open or running an exit transition). */
  present: boolean;
  /** True when the primary drawer above this companion is currently open. */
  primaryOpen: boolean;
}>;

/** Resolve the owning pair through its layout wrappers, never another card's seam. */
export function drawerSeamAround(inside: Element | null): HTMLElement | null {
  const card = inside?.closest('[data-nc-drawer]');
  return card?.parentElement?.nextElementSibling?.querySelector<HTMLElement>('[data-nc-drawer-seam]') ?? null;
}

/** Focus `element` and read the result back — CSS-based prediction disagreed with the engine. `aria-hidden`/`inert` are checked by attribute first because `focus()` succeeds into them. */
function focusTook(element: HTMLElement): boolean {
  if (element.closest('[aria-hidden="true"], [inert]') !== null) return false;
  element.focus();
  return document.activeElement === element;
}

export function Drawer({ open, title, titleDialogAction, titleActions, headerActions, mobileBackLabel, mobileHeader, closeLabel = 'Close conversation', onClose, children, footer, resize, companion, inline = false, retained = false, id, stacked = false, resizeGroup: suppliedResizeGroup = null, retainCompanion = false, companionVisible: suppliedCompanionVisible, restoreFocusOnClose = true }: {
  open: boolean;
  /** A host taking over the same open conversation owns focus during the move. */
  restoreFocusOnClose?: boolean;
  /** Keep only the independent companion slot mounted when both panes are closed. */
  retainCompanion?: boolean;
  companionVisible?: boolean;
  id?: string;
  /** An independent second card displayed below this one, or switched on compact screens. */
  companion?: (group: PaneResizeGroup, slot: DrawerCompanionSlot) => ReactNode;
  /** Explicitly shares the host allocation and scrolling panes with a companion. */
  resizeGroup?: PaneResizeGroup | null;
  /** Keep the primary card mounted as companions open and close. */
  stacked?: boolean;
  /** Render inside a companion slot rather than positioning another overlay. */
  inline?: boolean;
  /** Keep an inline drawer's last frame painted while its parent stack companion cell animates out. */
  retained?: boolean;
  /** The drawer's accessible name, painted once: in the desktop header row, or in the shared compact Header. */
  title: string;
  /** The desktop heading opens a dialog on double-click or keyboard activation. */
  titleDialogAction?: DrawerTitleDialogAction;
  /** Optional control placed immediately beside the title. */
  titleActions?: ReactNode;
  /** Optional controls on the trailing side beside the close control. */
  headerActions?: ReactNode;
  /** Accessible destination announced by the compact header's back control. */
  mobileBackLabel?: string;
  /** Optional compact header supplied by the host for a modal presentation. */
  mobileHeader?: ReactNode;
  /** The desktop close control's accessible name; a drawer holding something other than the conversation says what it closes. */
  closeLabel?: string;
  onClose: () => void;
  children: ReactNode;
  /** Pinned below the scrolling body; a slot rather than the last child because the body scrolls and this must not. */
  footer?: ReactNode;
  /** Absent: no resize handle and the default width. Compact viewports are already full width, so they never show it. */
  resize?: DrawerResize;
}) {
  const compact = useCompactViewport();
  const isStack = stacked || companion !== undefined;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelFrameRef = useRef<HTMLDivElement | null>(null);
  const seamFrameRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const seamRef = useRef<HTMLDivElement | null>(null);
  const readingPorts = useMemo(
    () => inline
      ? { key: 'drawer', surface: panelRef, scroll: scrollRef }
      : { key: 'drawer', navigation: seamRef, surface: panelRef, scroll: scrollRef },
    [inline],
  );
  const captureReadingHost = useReadingHostRef(readingPorts, panelRef);

  const parentResizeGroup = suppliedResizeGroup;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const primaryCellRef = useRef<HTMLDivElement | null>(null);
  const companionCellRef = useRef<HTMLDivElement | null>(null);
  const companionFrameRef = useRef<HTMLDivElement | null>(null);
  const companionSurfaceRef = useRef<HTMLDivElement | null>(null);
  const companionSeamFrameRef = useRef<HTMLDivElement | null>(null);
  const companionSeamRef = useRef<HTMLDivElement | null>(null);
  const companionReadingPorts = useMemo(
    () => ({ key: 'drawer', navigation: companionSeamRef, surface: companionSurfaceRef }),
    [],
  );
  const captureCompanionReadingHost = useReadingHostRef(companionReadingPorts, companionSurfaceRef);

  const [panes] = useState(() => new Set<HTMLElement>());
  const ownResizeGroup = useMemo<PaneResizeGroup>(() => ({ host: hostRef, panes }), [panes]);
  const resizeGroup = parentResizeGroup ?? (isStack ? ownResizeGroup : null);

  const width = compact ? undefined : resize;
  const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  // Stack-level split ratio state (desktop only, active when both panes are open).
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [splitDragging, setSplitDragging] = useState(false);

  const [exitState, setExitState] = useState({ active: false });
  const [companionExitState, setCompanionExitState] = useState({ active: false });
  // A zero-distance completion must still commit the derived first exit frame,
  // even when its final boolean equals the state before this transition.
  const setClosing = useCallback((active: boolean) => { setExitState({ active }); }, []);
  const setCompanionClosing = useCallback((active: boolean) => { setCompanionExitState({ active }); }, []);

  const wasOpen = useRef(open);
  const secondaryOpen = isStack && (suppliedCompanionVisible ?? (open && companion !== undefined));
  const wasSecondaryOpen = useRef(secondaryOpen);
  const anyOpen = open || secondaryOpen;
  const bothOpen = open && secondaryOpen;

  const stackMode: StackMode = !anyOpen ? 'closed'
    : open && !secondaryOpen ? 'primary-only'
    : !open && secondaryOpen ? 'companion-only'
    : 'split';

  const { animating: verticalAnimating, verticalClosing, cancel: cancelVerticalMotion } = useStackVerticalMotion({
    enabled: isStack && !compact,
    mode: stackMode,
    ratio: splitRatio,
    hostRef,
    primaryCellRef,
    companionCellRef,
    scrollRef,
    resizeGroup,
  });

  // Synchronously derive the first exit frame so closing never drops a card for one frame.
  // Vertical closing only applies while the sibling remains open; closing both switches to horizontal exit.
  const primaryVerticalRetained = isStack && !compact && anyOpen && (
    verticalClosing === 'primary' || (wasOpen.current && !open && secondaryOpen && !reducedMotion)
  );
  const companionVerticalRetained = isStack && !compact && anyOpen && (
    verticalClosing === 'companion' || (wasSecondaryOpen.current && !secondaryOpen && open && !reducedMotion)
  );

  // Horizontal edge-reveal owns 0<->1 only; inline cards are animated by their parent stack slot.
  const primaryHorizontalAllowed = !compact && !inline && (!isStack || (!secondaryOpen && !companionVerticalRetained));
  const closing = primaryHorizontalAllowed && (exitState.active || (wasOpen.current && !open && !reducedMotion));
  const companionHorizontalAllowed = isStack && !compact && !open && !closing && !primaryVerticalRetained;
  const companionHorizontalClosing = companionHorizontalAllowed
    && (companionExitState.active || (wasSecondaryOpen.current && !secondaryOpen && !reducedMotion));

  const primaryPresent = open || closing || primaryVerticalRetained || (inline && retained);
  const companionVisible = suppliedCompanionVisible ?? ((open || closing) && companion !== undefined);
  const companionPresent = isStack && (secondaryOpen || companionHorizontalClosing || companionVerticalRetained);
  const stackRegisterOpen = inline ? false : isStack ? (!compact && anyOpen) : open;

  // Register once with the nearest layout shell so both Conversation and solo Terminal retract Report smoothly.
  useEffect(() => {
    if (!stackRegisterOpen) return;
    const node = isStack ? hostRef.current : panelRef.current;
    if (node === null) return;
    let release: (() => void) | undefined;
    node.dispatchEvent(new CustomEvent<DrawerRegistration>(DRAWER_REGISTER_EVENT, {
      bubbles: true, detail: { accept: cleanup => { release = cleanup; } },
    }));
    return () => { release?.(); };
  }, [stackRegisterOpen, isStack]);

  useLayoutEffect(() => {
    const pane = scrollRef.current;
    if (pane === null || resizeGroup === null) return;
    resizeGroup.panes.add(pane);
    return () => { resizeGroup.panes.delete(pane); };
  }, [resizeGroup, primaryPresent]);

  const shouldRestoreFocus = useRef(false);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  // A companion may be removed by its owner instead of receiving open=false.
  // Restore while its focused DOM is still attached, before React removes it.
  useLayoutEffect(() => () => {
    const pane = panelRef.current;
    if (pane === null || !pane.contains(document.activeElement)) return;
    const target = previouslyFocusedRef.current;
    if (target !== null && target.isConnected && target !== document.body && focusTook(target)) return;
    document.querySelector<HTMLElement>('[data-nc-page-title]')?.focus();
  }, []);

  /* Retracting panels show their last frame. Resource retention belongs only to the independent companion slot. A ref must never cause a render. */
  const lastFrame = useRef<{
    title: string;
    headerActions?: ReactNode; mobileBackLabel?: string; children: ReactNode; footer?: ReactNode;
  }>({ title, mobileBackLabel, children, footer });
  useLayoutEffect(() => {
    if (open) lastFrame.current = { title, mobileBackLabel, children, footer };
  }, [open, title, mobileBackLabel, children, footer]);
  const frame = open ? { title, mobileBackLabel, children, footer } : lastFrame.current;

  // Derive the first exit frame from the last committed open value so closing
  // never drops the surface between commits. Only effects mutate the snapshot.
  useLayoutEffect(() => {
    if (open !== wasOpen.current) {
      const retracts = wasOpen.current && !open && primaryHorizontalAllowed && !reducedMotion;
      shouldRestoreFocus.current = wasOpen.current && !open && restoreFocusOnClose;
      wasOpen.current = open;
      setClosing(retracts);
    } else if (compact || !primaryHorizontalAllowed) {
      setClosing(false);
    }
  }, [open, compact, primaryHorizontalAllowed, reducedMotion, restoreFocusOnClose, setClosing]);

  useLayoutEffect(() => {
    if (secondaryOpen !== wasSecondaryOpen.current) {
      const retracts = wasSecondaryOpen.current && !secondaryOpen && companionHorizontalAllowed && !reducedMotion;
      wasSecondaryOpen.current = secondaryOpen;
      setCompanionClosing(retracts);
    } else if (compact || !companionHorizontalAllowed) {
      setCompanionClosing(false);
    }
  }, [secondaryOpen, compact, companionHorizontalAllowed, reducedMotion, setCompanionClosing]);

  useSurfacePresence({
    parts: { kind: 'paired',
      primary: { element: panelRef, readFrame: () => readSurfaceFrame(panelFrameRef.current) },
      peer: { element: seamRef, readFrame: () => readSurfaceFrame(seamFrameRef.current) } },
    geometry: { kind: 'edge-reveal', origin: { kind: 'paired-edge', edge: 'inline-end' } },
    open,
    present: !compact && primaryPresent,
    enabled: primaryHorizontalAllowed,
    onExited: () => { setClosing(false); },
  });

  useSurfacePresence({
    parts: { kind: 'paired',
      primary: { element: companionSurfaceRef, readFrame: () => readSurfaceFrame(companionFrameRef.current) },
      peer: { element: companionSeamRef, readFrame: () => readSurfaceFrame(companionSeamFrameRef.current) } },
    geometry: { kind: 'edge-reveal', origin: { kind: 'paired-edge', edge: 'inline-end' } },
    open: secondaryOpen,
    present: !compact && companionPresent,
    enabled: companionHorizontalAllowed,
    onExited: () => { setCompanionClosing(false); },
  });

  const dismissalLayer = <LayerDismissal {...{
    isActive: open,
    onDismiss: onClose,
    getContainer: () => panelRef.current,
    isPresent: () => {
      const layers = [...document.querySelectorAll<HTMLElement>('[data-nc-escape-layer]')]
        .filter(layer => layer.closest('[hidden]') === null);
      return open && panelRef.current !== null && layers.at(-1) === panelRef.current;
    },
  }} />;

  // `preventScroll` is load-bearing on open: the card enters translated, so a default `focus()` pans the page for a frame. Close restores without it so a scrolled-away opener is brought back into view.
  useEffect(() => {
    if (open) {
      const active = document.activeElement as HTMLElement | null;
      const panel = panelRef.current;
      /* Content and companions can claim focus in the same commit. Their effects run first. */
      if (active !== null && (panel?.contains(active) || hostRef.current?.contains(active))) return;
      previouslyFocusedRef.current = active;
      panel?.focus({ preventScroll: true });
      return;
    }
    /* `app/shell` hides the panel column off `[data-nc-drawer]` for the length of the exit animation, and the opener is almost always in that column, so restoring while `closing` is a silent no-op onto `<body>`. */
    if (!shouldRestoreFocus.current) return;
    const target = previouslyFocusedRef.current;
    /* `document.body` is excluded by hand: it answers `focus()` by keeping focus exactly where the failure mode puts it. */
    const openerTook = target !== null && target.isConnected
      && target !== document.body && focusTook(target);
    if (openerTook) {
      shouldRestoreFocus.current = false;
      return;
    }
    /* An opener that refused focus while `closing` may just be waiting for the animation; leave the restore armed for the rerun. A disconnected opener takes the fallback with no wait. */
    if (closing && target !== null && target.isConnected) return;
    shouldRestoreFocus.current = false;
    const fallback = document.querySelector<HTMLElement>('[data-nc-page-title]');
    if (fallback !== null && document.contains(fallback)) fallback.focus();
  }, [open, closing]);

  const previewSplitRatio = useCallback((next: number) => {
    cancelVerticalMotion();
    const host = hostRef.current;
    if (host !== null) {
      host.style.gridTemplateRows = staticGridRows('split', next) ?? '';
    }
  }, [cancelVerticalMotion]);

  const companionSlot = useMemo<DrawerCompanionSlot>(() => ({
    animating: verticalAnimating || (bothOpen && !compact && splitDragging) || companionHorizontalClosing,
    present: companionPresent,
    primaryOpen: open,
  }), [verticalAnimating, bothOpen, compact, splitDragging, companionHorizontalClosing, companionPresent, open]);

  /* Compact pages and reduced motion skip the exit transition, so closing never waits for one the stylesheet does not play. */
  if (!primaryPresent && !companionPresent && !(retainCompanion && companion !== undefined) && !companionVisible) return null;
  /* `data-nc-drawer` is the marker `app/shell` hides the trailing PanelCard by; a CSS Module class cannot be named across modules. Inline drawers defer markers and seam to their parent stack companion slot. */
  const card = (
    <>
    <div ref={panelFrameRef} data-nc-drawer-frame="" hidden={!primaryPresent}
      className={`${styles.positioner} ${inline ? styles.embedded : ''}`}>
    <CardFrame
      id={id}
      hidden={!primaryPresent}
      inert={!open}
      aria-hidden={!open || undefined}
      ref={captureReadingHost}
      className={`${styles.drawer} ${closing ? styles.drawerClosing : ''}`}
      role={inline ? 'region' : 'complementary'}
      data-nc-drawer={!inline && primaryPresent ? '' : undefined}
      data-nc-drawer-open={!inline && open ? '' : undefined}
      data-nc-escape-layer={open ? '' : undefined}
      data-nc-drawer-resizable={width !== undefined && !isStack && parentResizeGroup === null ? '' : undefined}
      /* Labelled once: by the painted desktop title, or, compact, by the name the shared Header also paints. */
      {...(compact && !inline ? { 'aria-label': frame.title } : { 'aria-labelledby': titleId })}
      tabIndex={-1}
    >
      {/* The header is before the scroller in the DOM, so the first Tab out of the container lands on its controls. */}
      {compact && !inline ? (
        <div className={styles.mobileHeader}>
          {mobileHeader ?? <MobileHeader
            title={frame.title}
            backLabel={frame.mobileBackLabel}
            onBack={onClose}
          />}
        </div>
      ) : (
        <DrawerHeader
          title={frame.title}
          titleId={titleId}
          titleDialogAction={open ? titleDialogAction : undefined}
          titleActions={titleActions}
          closeLabel={closeLabel}
          closeTitle="Close"
          onClose={onClose}
        >
          {headerActions}
        </DrawerHeader>
      )}
      <div ref={scrollRef} className={styles.scroll} data-nc-drawer-scroll="">
        <div className={styles.bodyInner}>
          {frame.children}
        </div>
      </div>
      {frame.footer != null && <div className={styles.footer}>{frame.footer}</div>}
      {/* Last in the card so the first Tab off the container still lands on the header. Mounted only while open: the edge's lifetime is the drag's, so a close mid-drag ends it. */}
      {open && width !== undefined && !isStack && parentResizeGroup === null
        && <ResizeEdge resize={width} panelRef={panelFrameRef} scrollRef={scrollRef} group={resizeGroup} />}
    </CardFrame>
    </div>
    {/* The seam is after the card in source order deliberately and is not marked `data-nc-drawer`: one drawer must present one marker for `app/shell`'s `:has()` rule. Inline drawers share the stack's companion seam. */}
    {!inline && (
      <div ref={seamFrameRef} data-nc-drawer-frame="" className={styles.seamPositioner}>
      <div
        ref={seamRef}
        inert={!open}
        aria-hidden={!open || undefined}
        className={`${styles.seam} ${closing ? styles.seamClosing : ''}`}
        data-nc-drawer-seam=""
      />
      </div>
    )}
    </>
  );
  if (!isStack) return <>{dismissalLayer}<LayerDepthProvider>{card}</LayerDepthProvider></>;

  const stackActive = primaryPresent || companionPresent;
  const gridRows = compact ? undefined : staticGridRows(
    stackMode === 'closed'
      ? (primaryPresent ? 'primary-only' : companionPresent ? 'companion-only' : 'closed')
      : stackMode,
    splitRatio,
  );
  return (
    <>
      {dismissalLayer}
      <div
        hidden={!stackActive}
        ref={hostRef}
        className={styles.stack}
        style={gridRows === undefined ? undefined : { gridTemplateRows: gridRows }}
        data-nc-drawer-stack=""
        data-nc-drawer-split={!compact && primaryPresent && companionPresent ? '' : undefined}
        data-nc-drawer-resizable={width !== undefined && parentResizeGroup === null && stackActive ? '' : undefined}
      >
        <div ref={primaryCellRef} className={`${styles.cell} ${styles.primaryCell}`} hidden={!primaryPresent}>
          <LayerDepthProvider>{primaryPresent ? card : null}</LayerDepthProvider>
        </div>
        <div className={styles.splitGap} hidden={compact || (!bothOpen && verticalClosing === null)}>
          {!compact && bothOpen && (
            <SplitEdge
              ratio={splitRatio}
              hostRef={hostRef}
              scrollRef={scrollRef}
              group={resizeGroup}
              onPreview={previewSplitRatio}
              onCommit={setSplitRatio}
              onDraggingChange={setSplitDragging}
            />
          )}
        </div>
        <div ref={companionCellRef} className={`${styles.cell} ${styles.companionCell}`} hidden={!companionPresent}>
          <div ref={companionFrameRef} data-nc-drawer-frame="" className={styles.positioner}>
            <div
              ref={captureCompanionReadingHost}
              className={`${styles.companionSurface} ${companionHorizontalClosing ? styles.drawerClosing : ''}`}
              data-nc-drawer={companionPresent ? '' : undefined}
              data-nc-drawer-open={secondaryOpen ? '' : undefined}
              inert={!secondaryOpen}
              aria-hidden={!secondaryOpen || undefined}
            >
              {companion?.(ownResizeGroup, companionSlot)}
            </div>
          </div>
          <div ref={companionSeamFrameRef} data-nc-drawer-frame="" className={styles.seamPositioner}>
            <div
              ref={companionSeamRef}
              inert={!secondaryOpen}
              aria-hidden={!secondaryOpen || undefined}
              className={`${styles.seam} ${companionHorizontalClosing ? styles.seamClosing : ''}`}
              data-nc-drawer-seam=""
            />
          </div>
        </div>
        {/* The host owns one width/edge while either pane is open. The primary may exit and unmount independently. */}
        {anyOpen && width !== undefined && parentResizeGroup === null
          && <ResizeEdge resize={width} panelRef={hostRef} scrollRef={scrollRef} group={resizeGroup} />}
      </div>
    </>
  );
}
