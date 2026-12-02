import { Suspense, useEffect, useRef } from 'react';
import type { TerminalDto } from '../../../../../core/api/perga-v1.ts';
import { TerminalSurface, type TerminalConnectionStatus, type XtermViewHandle } from '../../../systems/terminal/surface.tsx';
import { CardFrame } from '../../../ui/card-frame/public.tsx';
import { Divider } from '../../../ui/divider/public.tsx';
import { DrawerHeader } from '../../../ui/drawer/header.tsx';
import {
  DrawerHeaderControls,
  DrawerHeaderMenuMeta,
  DrawerHeaderNotice,
  DrawerSwitcher,
  DrawerSwitcherGroup,
  DrawerSwitcherRow,
  drawerHeaderMenuButtonClass,
  type DrawerHeaderNoticeTone,
} from '../../../ui/drawer/header-controls.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { DropdownMenu, DropdownMenuItem } from '../../../ui/menu/public.tsx';
import { writeClipboardText } from '../../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../../ui/state/public.ts';
import styles from './workbench.module.css';

const COPY_FEEDBACK_MS = 2000;

function terminalNotice(
  status: TerminalDto['status'],
  connection: TerminalConnectionStatus,
  copyStatus: 'idle' | 'copied' | 'failed',
): Readonly<{ label: string; tone: DrawerHeaderNoticeTone }> | null {
  if (copyStatus === 'copied') return { label: 'Path copied', tone: 'muted' };
  if (copyStatus === 'failed') return { label: 'Copy failed', tone: 'error' };
  if (status === 'failed') return { label: 'Session failed.', tone: 'error' };
  if (status === 'superseded') return { label: 'Session replaced.', tone: 'muted' };
  if (status === 'exited' || connection === 'exited') return { label: 'Session exited.', tone: 'muted' };
  if (connection === 'closed') return { label: 'Disconnected', tone: 'warning' };
  return connection === 'connected' ? null : { label: 'Connecting…', tone: 'live' };
}

function terminalRowMeta(status: TerminalDto['status']): string | null {
  if (status === 'failed') return 'Failed';
  if (status === 'superseded') return 'Replaced';
  if (status === 'exited') return 'Exited';
  return null;
}

export function TerminalPane({
  terminal,
  terminals = [],
  visible,
  focused,
  resizeFrozen = false,
  pending = false,
  onSelect,
  onNewSession,
  onOpenConversation,
  onHide,
  onRemove,
}: {
  terminal: TerminalDto;
  terminals?: readonly TerminalDto[];
  visible: boolean;
  focused: boolean;
  resizeFrozen?: boolean;
  pending?: boolean;
  onSelect?: (id: string) => void;
  onNewSession?: (returnFocus: HTMLElement | null) => void;
  onOpenConversation?: () => void;
  onHide: () => void;
  onRemove: () => void;
}) {
  const [connection, setConnection] = useState<TerminalConnectionStatus>('connecting');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const viewRef = useRef<XtermViewHandle | null>(null);
  const title = terminal.title || 'Terminal';
  const notice = terminalNotice(terminal.status, connection, copyStatus);
  const canReconnect = terminal.status !== 'exited' && terminal.status !== 'superseded' && connection !== 'exited';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyWorkingDirectory = async () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyStatus('idle');
    let nextStatus: 'copied' | 'failed' = 'copied';
    try {
      await writeClipboardText(terminal.cwd);
    } catch {
      nextStatus = 'failed';
    }
    if (!mountedRef.current) return;
    setCopyStatus(nextStatus);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopyStatus('idle');
    }, COPY_FEEDBACK_MS);
  };

  const switcherNode = onSelect === undefined && onNewSession === undefined ? null : (
    <DrawerSwitcher
      label="Switch terminal"
      width={260}
      isOpen={switcherOpen}
      onOpenChange={setSwitcherOpen}
      triggerLabel={terminals.length > 1 ? `Switch terminal, ${terminals.length} terminals` : 'Switch terminal'}
      leading={<Icon name="terminal" size="sm" />}
      count={terminals.length > 1 ? terminals.length : undefined}
    >
      <DrawerSwitcherGroup title="Terminals">
        {terminals.map((item) => {
          const active = item.id === terminal.id;
          return (
            <DrawerSwitcherRow
              key={item.id}
              icon={<Icon name={active ? 'check' : 'terminal'} size="sm" />}
              label={item.title || 'Terminal'}
              meta={terminalRowMeta(item.status)}
              current={active}
              onClick={() => {
                setSwitcherOpen(false);
                onSelect?.(item.id);
              }}
            />
          );
        })}
      </DrawerSwitcherGroup>
      {onNewSession !== undefined && (
        <>
          <Divider />
          <DrawerSwitcherRow
            icon={<Icon name="plus" size="sm" />}
            label="New terminal"
            disabled={pending}
            onClick={(event) => {
              setSwitcherOpen(false);
              onNewSession(event.currentTarget);
            }}
          />
        </>
      )}
    </DrawerSwitcher>
  );

  const actionsNode = (
    <DrawerHeaderControls>
      {notice !== null && <DrawerHeaderNotice label={notice.label} tone={notice.tone} role="status" />}
      {switcherNode}
      <DropdownMenu
        placement="below"
        alignment="end"
        button={{
          label: `Terminal actions for ${title}`,
          icon: <Icon name="more" size="sm" />,
          isIconOnly: true,
          variant: 'ghost',
          size: 'sm',
          className: drawerHeaderMenuButtonClass,
        }}
      >
        <DrawerHeaderMenuMeta eyebrow="Working directory" selectable>
          <code className={styles.menuPath} title={terminal.cwd}>{terminal.cwd}</code>
        </DrawerHeaderMenuMeta>
        <DropdownMenuItem label="Copy working directory" onClick={() => { void copyWorkingDirectory(); }} />
        {onNewSession !== undefined && (
          <DropdownMenuItem label="New terminal" isDisabled={pending} onClick={() => { onNewSession(null); }} />
        )}
        {canReconnect && (
          <DropdownMenuItem label="Reconnect" onClick={() => { viewRef.current?.refresh(); }} />
        )}
        {onOpenConversation !== undefined && (
          <>
            <Divider />
            <DropdownMenuItem label="Open conversation" onClick={onOpenConversation} />
          </>
        )}
        <Divider />
        <DropdownMenuItem label={`Delete terminal ${title}`} variant="destructive" onClick={onRemove} />
      </DropdownMenu>
    </DrawerHeaderControls>
  );

  return (
    <CardFrame
      className={styles.pane}
      elevation="flat"
      data-nc-terminal-pane={terminal.id}
      hidden={!visible}
      inert={!visible}
      aria-hidden={!visible || undefined}
    >
      <DrawerHeader
        title={title}
        closeLabel="Hide terminal"
        onClose={onHide}
      >
        {actionsNode}
      </DrawerHeader>
      <div className={styles.terminalBody}>
        <Suspense fallback={<span role="status">Loading terminal…</span>}>
          <TerminalSurface
            terminalId={terminal.id}
            visible={visible}
            focused={focused}
            resizeFrozen={resizeFrozen}
            viewRef={viewRef}
            onStatusChange={setConnection}
          />
        </Suspense>
      </div>
    </CardFrame>
  );
}
