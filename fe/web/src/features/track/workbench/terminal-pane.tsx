import { Suspense } from 'react';
import type { TerminalDto } from '../../../../../core/api/perga-v1.ts';
import { TerminalSurface, type TerminalConnectionStatus } from '../../../systems/terminal/surface.tsx';
import { CardFrame } from '../../../ui/card-frame/public.tsx';
import { DrawerHeader } from '../../../ui/drawer/header.tsx';
import { PathLabel } from '../../../ui/path-label/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import styles from './workbench.module.css';

function statusText(status: TerminalDto['status'], connection: TerminalConnectionStatus): string | null {
  if (status === 'failed') return 'Session failed.';
  if (status === 'superseded') return 'Session replaced.';
  if (status === 'exited' || connection === 'exited') return 'Session exited.';
  if (connection === 'closed') return 'Disconnected';
  return connection === 'connected' ? null : 'Connecting…';
}

export function TerminalPane({ terminal, visible, focused, onHide, onRemove }: {
  terminal: TerminalDto;
  visible: boolean;
  focused: boolean;
  onHide: () => void;
  onRemove: () => void;
}) {
  const [connection, setConnection] = useState<TerminalConnectionStatus>('connecting');
  const title = terminal.title || 'Terminal';
  const status = statusText(terminal.status, connection);

  return <CardFrame className={styles.pane} elevation="flat"
    data-nc-terminal-pane={terminal.id} data-nc-header-scope=""
    hidden={!visible} inert={!visible} aria-hidden={!visible || undefined}>
    <DrawerHeader title={title} status={status === null ? undefined : <span role="status">{status}</span>}
      closeLabel="Hide terminal" onClose={onHide} onDelete={onRemove} deleteLabel={`Delete terminal ${title}`} />
    <PathLabel label="Working directory" path={terminal.cwd} />
    <div className={styles.terminalBody}>
      <Suspense fallback={<span role="status">Loading terminal…</span>}>
        <TerminalSurface terminalId={terminal.id} visible={visible} focused={focused} onStatusChange={setConnection} />
      </Suspense>
    </div>
  </CardFrame>;
}
