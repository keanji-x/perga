import { useEffect, useRef, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Drawer } from '../../ui/drawer/public.tsx';
import { EmbeddedReadingHost } from '../../ui/drawer/reading-host.tsx';
import { LayerDepthProvider } from '../../ui/layer/public.tsx';
import { mobileFontClassName } from '../../ui/mobile-font/public.ts';
import { RetainedPortal } from '../../ui/retained-portal/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { MobileConversationSheet } from './mobile-conversation-sheet.tsx';
import styles from './conversation-surface.module.css';
import sheetStyles from './mobile-conversation-sheet.module.css';

export type EmbeddedConversationPresentation = Readonly<{
  active: boolean;
  host: HTMLDivElement | null;
  footerPrefix?: ReactNode;
  emptyIntroduction?: ReactNode;
  label?: string;
  defaultRowOnly?: boolean;
  retainDefaultOnSend?: boolean;
}>;

type ConversationSurfaceProps = ComponentProps<typeof Drawer> & Readonly<{
  embedded?: EmbeddedConversationPresentation;
  centerEmptyComposer?: boolean;
  mobileSheet: boolean;
  contextTitle?: string;
  mobileSubtitle?: string;
  sessionHeader?: ReactNode;
  focusInput?: boolean;
}>;

export function ConversationSurface({
  embedded, centerEmptyComposer = false, mobileSheet, contextTitle, mobileSubtitle,
  titleActions, sessionHeader, focusInput = false, ...props
}: ConversationSurfaceProps) {
  const [desktopNode, setDesktopNode] = useState<HTMLDivElement | null>(null);
  const [embeddedNode, setEmbeddedNode] = useState<HTMLDivElement | null>(null);
  const [mobileFooterNode, setMobileFooterNode] = useState<HTMLDivElement | null>(null);
  const [mobilePresent, setMobilePresent] = useState(false);
  const [editing, setEditing] = useState(false);
  const wasOpen = useRef(props.open);
  if (props.open && !wasOpen.current) setEditing(false);
  wasOpen.current = props.open;

  const lastOpenFooter = useRef({ content: props.footer, id: props.id });
  if (props.open) lastOpenFooter.current = { content: props.footer, id: props.id };
  const destination = mobileSheet ? mobileFooterNode : (embedded?.active ? embeddedNode : desktopNode);
  const footerMounted = props.open || (mobileSheet ? mobilePresent : destination !== null);
  // The desktop footer's ref can arrive after the mobile slot unmounts.
  // Finish that handoff before letting a desktop companion take focus.
  const footerWasInSheet = useRef(false);
  useEffect(() => {
    if (destination !== null || !props.open) footerWasInSheet.current = mobileSheet;
  }, [destination, mobileSheet, props.open]);

  return <>
    {embedded?.host != null && createPortal(
      <EmbeddedReadingHost
        centeredFooter={centerEmptyComposer}
        id={props.id}
        label={embedded.label ?? (props.title || 'Conversation')}
        hidden={!embedded.active}
        footer={<>{centerEmptyComposer && embedded.emptyIntroduction}<div ref={setEmbeddedNode} />{embedded.footerPrefix}</>}
      >
        {embedded.active ? <>
          {(titleActions !== undefined || sessionHeader !== undefined) && <div className={styles.embeddedHeader}>{titleActions}{sessionHeader}</div>}
          {props.children}
        </> : null}
      </EmbeddedReadingHost>,
      embedded.host,
    )}
    <Drawer
      {...props}
      id={embedded?.active ? undefined : props.id}
      titleActions={titleActions}
      headerActions={sessionHeader}
      open={!embedded?.active && !mobileSheet && props.open}
      restoreFocusOnClose={!embedded?.active}
      companionVisible={!mobileSheet && props.companionVisible}
      footer={mobileSheet ? undefined : <div ref={setDesktopNode} />}
    >
      {mobileSheet || embedded?.active ? null : props.children}
    </Drawer>
    <MobileConversationSheet
      enabled={mobileSheet}
      open={props.open}
      id={props.id}
      title={props.title}
      contextTitle={contextTitle}
      mobileSubtitle={mobileSubtitle}
      titleActions={titleActions}
      titleDialogAction={props.titleDialogAction}
      sessionHeader={sessionHeader}
      closeLabel={props.closeLabel}
      onClose={props.onClose}
      focusInput={focusInput}
      editing={editing}
      onFooterHost={setMobileFooterNode}
      onPresentChange={setMobilePresent}
    >
      {props.children}
    </MobileConversationSheet>
    <LayerDepthProvider>
      <RetainedPortal destination={destination} active={props.open} mounted={footerMounted}
        preserveFocus={mobileSheet || !props.companionVisible || footerWasInSheet.current}>
        <div
          className={mobileSheet ? `${sheetStyles.footerContent} ${mobileFontClassName}` : undefined}
          data-nc-chat-footer={mobileSheet ? '' : undefined}
          data-nc-conversation-region={lastOpenFooter.current.id}
          onFocusCapture={event => {
            if (event.target instanceof HTMLElement && event.target.matches('[contenteditable="true"], textarea')) setEditing(true);
          }}
        >{lastOpenFooter.current.content}</div>
      </RetainedPortal>
    </LayerDepthProvider>
  </>;
}
