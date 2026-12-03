import { useMemo, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Drawer } from '../../ui/drawer/public.tsx';
import { EmbeddedReadingHost } from '../../ui/drawer/reading-host.tsx';
import { useState } from '../../ui/state/public.ts';
import { MobileConversationSheet } from './mobile-conversation-sheet.tsx';
import styles from './conversation-surface.module.css';

export type EmbeddedConversationPresentation = Readonly<{
  active: boolean;
  host: HTMLDivElement | null;
  footerPrefix?: ReactNode;
  emptyIntroduction?: ReactNode;
  label: string;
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
  const footerNode = embedded?.active ? embeddedNode : desktopNode;
  const desktopSlot = useMemo(() => ({ current: footerNode }), [footerNode]);

  // Keep the embedded targets and the sheet owner mounted across presentations.
  // Sheet moves the one footer and retains its caret.
  return <>
    {embedded?.host != null && createPortal(
      <EmbeddedReadingHost
        centeredFooter={centerEmptyComposer}
        id={props.id}
        label={embedded.label}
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
      titleActions={titleActions}
      headerActions={sessionHeader}
      open={!embedded?.active && !mobileSheet && props.open}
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
      desktopFooterRef={desktopSlot}
      footer={props.footer}
    >
      {props.children}
    </MobileConversationSheet>
  </>;
}
