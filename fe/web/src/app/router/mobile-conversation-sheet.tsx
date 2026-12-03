import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { DrawerTitle, type DrawerTitleDialogAction } from '../../ui/drawer/header.tsx';
import { useReadingHostRef } from '../../ui/drawer/reading-host.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { mobileFontClassName } from '../../ui/mobile-font/public.ts';
import { Sheet, type SheetProps } from '../../ui/sheet/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useVisibleViewport } from '../../ui/viewport/public.ts';
import styles from './mobile-conversation-sheet.module.css';

type MobileConversationSheetProps = Readonly<{
  enabled: boolean;
  open: boolean;
  id?: string;
  title: string;
  contextTitle?: string;
  mobileSubtitle?: string;
  titleActions?: ReactNode;
  titleDialogAction?: DrawerTitleDialogAction;
  sessionHeader?: ReactNode;
  closeLabel?: string;
  onClose: () => void;
  focusInput: boolean;
  desktopFooterRef: SheetProps['desktopFooterRef'];
  footer?: ReactNode;
  children: ReactNode;
}>;

export function MobileConversationSheet({
  enabled, open, id, title, contextTitle, mobileSubtitle, titleActions, titleDialogAction,
  sessionHeader, closeLabel, onClose, focusInput, desktopFooterRef, footer, children,
}: MobileConversationSheetProps) {
  const [editing, setEditing] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const previousOpen = useRef(open);
  if (previousOpen.current !== open) {
    previousOpen.current = open;
    if (open) {
      setEditing(false);
      setFullscreen(false);
    }
  }
  const [navigationBottom, setNavigationBottom] = useState(0);
  const [footerHeight, setFooterHeight] = useState(0);
  const visibleViewport = useVisibleViewport(enabled);
  const restingViewportHeight = useRef(visibleViewport.height);
  if (!open && visibleViewport.bottomInset === 0) restingViewportHeight.current = visibleViewport.height;
  const expandedForInput = (focusInput || editing) && visibleViewport.height < restingViewportHeight.current;
  const dialog = useRef<HTMLDialogElement | null>(null);
  const mobileOverlay = useRef<HTMLDivElement>(null);
  const mobileReadingPorts = useMemo(() => ({ key: 'sheet', overlay: mobileOverlay }), []);
  const mobileReadingHost = useReadingHostRef<HTMLElement>(mobileReadingPorts);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // Preserve the application's public surface marker on the observed panel;
  // this ref never writes geometry or paint.
  const capturePanel = useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    node?.setAttribute('data-nc-mobile-chat-panel', '');
  }, []);
  const finalFocus = useRef<HTMLElement | null>(null);
  const originalFocus = useRef<HTMLElement | null>(null);
  const focusWasOpen = useRef(false);
  if (open && !focusWasOpen.current) {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !dialog.current?.contains(active)) originalFocus.current = active;
  }
  focusWasOpen.current = open;
  if (!open) {
    const origin = originalFocus.current;
    finalFocus.current = document.querySelector<HTMLElement>('[data-nc-chat-dock]') ?? (origin?.isConnected ? origin : null);
  }
  useLayoutEffect(() => {
    if (!enabled || !open) return;
    const navigation = document.querySelector<HTMLElement>('[data-nc-workspace-header] [data-nc-mobile-header]');
    if (navigation === null) return;
    const sync = () => {
      if (!navigation.isConnected || navigation.getClientRects().length === 0) return;
      const spacing = Number.parseFloat(getComputedStyle(navigation).paddingBottom);
      setNavigationBottom(navigation.getBoundingClientRect().bottom + spacing);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(navigation);
    sync();
    return () => { observer.disconnect(); };
  }, [enabled, open, setNavigationBottom]);
  const resolveInitialFocus = useCallback((host: HTMLElement) => host.querySelector<HTMLElement>('[contenteditable="true"], textarea:not([disabled])'), []);
  const requestedHeight = visibleViewport.height * (fullscreen ? 1 : expandedForInput ? 0.92 : 0.8);
  const sheetHeight = fullscreen ? requestedHeight : Math.min(requestedHeight, Math.max(0, visibleViewport.bottomEdge - navigationBottom));

  return <Sheet
    enabled={enabled}
    open={open}
    label={title || 'Conversation'}
    frame={{ heightPx: sheetHeight, bottomInsetPx: visibleViewport.bottomInset }}
    desktopFooterRef={desktopFooterRef}
    dialogRef={dialog}
    panelRef={capturePanel}
    finalFocusRef={finalFocus}
    focusInput={focusInput}
    resolveInitialFocus={resolveInitialFocus}
    onCloseRequest={onClose}
    onFooterHeight={setFooterHeight}
    footer={<div
      className={enabled ? `${styles.footerContent} ${mobileFontClassName}` : undefined}
      data-nc-chat-footer={enabled ? '' : undefined}
      data-nc-conversation-region={id}
      onFocusCapture={event => {
        if (event.target instanceof HTMLElement && event.target.matches('[contenteditable="true"], textarea')) setEditing(true);
      }}
    >{footer}</div>}
  >
    <section ref={mobileReadingHost} className={`${styles.content} ${mobileFontClassName}`} data-nc-fullscreen={fullscreen} id={id}>
      <header className={styles.conversationHeader}>
        <div className={styles.headerLeading}>
          <button type="button" className={styles.close} aria-label={fullscreen ? 'Collapse conversation' : 'Expand conversation'} aria-pressed={fullscreen} onClick={() => setFullscreen(value => !value)}>
            <Icon name={fullscreen ? 'compact' : 'fullscreen'} size="sm" />
          </button>
          {titleActions}
        </div>
        <div className={styles.headerTitleStack}>
          <DrawerTitle title={title || contextTitle} className={styles.conversationHeading} dialogAction={titleDialogAction} />
          {mobileSubtitle !== undefined && <span className={styles.conversationSubtitle}>{mobileSubtitle}</span>}
        </div>
        <div className={styles.headerTrailing}>
          {sessionHeader}
          <button type="button" className={styles.close} aria-label={closeLabel ?? 'Close conversation'} onClick={onClose}>
            <Icon name="close" size="sm" />
          </button>
        </div>
      </header>
      <div className={styles.messageViewport}>
        <div className={styles.messages} style={{ paddingBottom: `calc(${footerHeight}px + var(--space-4))`, scrollPaddingBottom: footerHeight }} data-nc-drawer-scroll="">{children}</div>
        <div ref={mobileOverlay} className={styles.scrollOverlay} style={{ bottom: footerHeight }} data-nc-chat-scroll-overlay="" />
      </div>
    </section>
  </Sheet>;
}
