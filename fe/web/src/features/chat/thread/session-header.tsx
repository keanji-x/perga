import { ActivitySwitcher, type ActivitySwitcherProps } from './activity-switcher.tsx';
import { useConversationCopy } from '../conversation-copy.tsx';
import { Button } from '../../../ui/button/public.tsx';
import { Divider } from '../../../ui/divider/public.tsx';
import {
  DrawerHeaderControls,
  DrawerHeaderMenuMeta,
  DrawerHeaderNotice,
  drawerHeaderMenuButtonClass,
  type DrawerHeaderNoticeTone,
} from '../../../ui/drawer/header-controls.tsx';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSubMenu } from '../../../ui/menu/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import type { AgentSessionDto, SessionItemsPageDto } from '../../../../../core/api/perga-v1.ts';
import { conversationDisplayTitle, type Conversation } from '../../../../../core/domain/conversation.ts';
import styles from './session-header.module.css';

export function MemorySaveButton({ pending = false, disabled = false, tooltip = 'Save to memory (/mem)', onSave }: Readonly<{
  pending?: boolean;
  disabled?: boolean;
  tooltip?: string;
  onSave: () => void;
}>) {
  return <Button isIconOnly label="Save to memory" tooltip={tooltip}
    icon={<Icon name="notebook-pen" size="sm" />} variant="ghost" size="sm" className={drawerHeaderMenuButtonClass}
    isDisabled={pending || disabled} onClick={onSave} />;
}

export function ConversationSessionHeader({ session, state, taskId, readonlyReason, workerPaused, mcpHealth, compactEnabled, resetEnabled, onCompact, onReset, onArchive, childSwitcher, activitySwitcher }: Readonly<{
  session: AgentSessionDto | null;
  taskId: string | null;
  state: SessionItemsPageDto['state'] | null;
  readonlyReason: SessionItemsPageDto['readonlyReason'];
  workerPaused: boolean;
  mcpHealth: SessionItemsPageDto['mcpHealth'];
  compactEnabled: boolean;
  resetEnabled: boolean;
  onCompact: () => void;
  onReset: () => void;
  onArchive?: () => void;
  activitySwitcher?: ActivitySwitcherProps;
  childSwitcher?: Readonly<{ conversations: readonly Conversation[]; onSelect: (conversation: Conversation) => void }>;
}>) {
  const copy = useConversationCopy(session);
  const roleLabel = session === null ? null : taskId !== null ? 'Worker' : session.isLead ? 'Primary' : 'Assistant';
  // Live execution phases and background task liveness belong to the bottom turn status bar.
  // Keep the header quiet unless a session-level condition or readonly lock needs attention.
  const sessionNotice: Readonly<{ label: string; tone: DrawerHeaderNoticeTone }> | null = state === 'unknown'
    ? { label: 'Status unknown', tone: 'error' }
    : state === 'stopping'
      ? { label: 'Stopping…', tone: 'warning' }
      : state === 'idle' && workerPaused
        ? { label: 'Paused', tone: 'warning' }
        : state === 'compacting'
          ? { label: 'Compacting…', tone: 'live' }
          : null;
  const readonlyLabel = readonlyReason === null ? null
    : readonlyReason === 'archived' ? 'Archived'
      : readonlyReason === 'track_closed' ? 'Track closed'
        : readonlyReason === 'waiting_task' ? 'Waiting on task'
          : readonlyReason === 'task_verifying' ? 'Verifying' : 'Ended';

  return <DrawerHeaderControls data-nc-session-header="">
    <VisuallyHidden role="status">{copy.status}</VisuallyHidden>
    <div className={styles.signals}>
      {copy.status && <DrawerHeaderNotice label={copy.status} tone={copy.status === 'Copied' ? 'muted' : 'error'} />}
      {sessionNotice !== null && <DrawerHeaderNotice label={sessionNotice.label} tone={sessionNotice.tone} />}
      {mcpHealth != null && <DrawerHeaderNotice label="Tools disconnected" tone="error" />}
      {readonlyLabel !== null && <DrawerHeaderNotice label={readonlyLabel} tone="muted" />}
    </div>
    {activitySwitcher !== undefined && <ActivitySwitcher {...activitySwitcher} />}
    <DropdownMenu placement="below" alignment="end" button={{ label: 'Session actions', icon: <Icon name="more" size="sm" />, isIconOnly: true, variant: 'ghost', size: 'sm', className: drawerHeaderMenuButtonClass }}>
      {roleLabel !== null && <>
        <DrawerHeaderMenuMeta>
          <span className={styles.menuRole}>{roleLabel}</span>
        </DrawerHeaderMenuMeta>
        <Divider />
      </>}
      {childSwitcher !== undefined && <DropdownMenuSubMenu label="Child conversations">
        {childSwitcher.conversations.map(child => <DropdownMenuItem key={child.id}
          label={conversationDisplayTitle(child)} onClick={() => childSwitcher.onSelect(child)} />)}
      </DropdownMenuSubMenu>}
      {copy.menu}
      <DropdownMenuItem label="Compact context /compact" isDisabled={!compactEnabled} onClick={onCompact} />
      <DropdownMenuItem label="Reset context /reset" variant="destructive" isDisabled={!resetEnabled} onClick={onReset} />
      {onArchive !== undefined && <DropdownMenuItem label={readonlyReason === 'archived' ? 'Restore conversation' : 'Archive conversation'} onClick={onArchive} />}
    </DropdownMenu>
  </DrawerHeaderControls>;
}
