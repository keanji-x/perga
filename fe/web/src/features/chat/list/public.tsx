// The conversation list module of a route's panel card: presentational, it fetches nothing and opens nothing.

import { ListText } from '../../../ui/list-typography/public.tsx';
import { useId, type ReactNode } from 'react';
import { useState } from '../../../ui/state/public.ts';
import { DropdownMenu, DropdownMenuItem } from '../../../ui/menu/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import { useConversationCopy } from '../conversation-copy.tsx';
import { ConversationGroups } from './groups.tsx';
import { activityLabelOf, activityOrder, type ActivityState, type CardActivity } from '../../../../../core/domain/activity.ts';
import { conversationDisplayTitle, CONVERSATION_KIND_LABEL, type Conversation } from '../../../../../core/domain/conversation.ts';
import { deriveConversationList } from '../../../../../core/view/conversation-list.ts';
import { ContextBranchToggle, ContextItem, ContextMoreRow } from '../../../ui/panel-card/context.tsx';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { EmptyState } from '../../../ui/empty-state/public.tsx';
import styles from './list.module.css';

export type ChatListProps = Readonly<{
  conversations: readonly Conversation[];
  /** The kernel's per-card verdicts keyed by card id (a row's id is its card id); a caller with no overlay passes `{}`. */
  cards: Readonly<Record<string, CardActivity>>;
  /** Which row is open in the drawer, if any. */
  activeId?: string | null;
  /** Whether to name the track on each row — false when the page *is* a track. */
  showTrack?: boolean;
  /** Contextual entries reuse the ordinary list activity fold. */
  context?: boolean;
  variant?: 'panel' | 'mobile-page';
  unreadIds?: ReadonlySet<string>;
  /** Explicit question ownership from the host, independent of per-card execution activity. */
  awaitingInputIds?: ReadonlySet<string>;
  onOpen: (conversation: Conversation) => void;
  onArchive?: (cardId: string, archived: boolean) => Promise<void>;
  onRequestRename?: (conversation: Conversation) => void;
}>;

export function ChatList({
  conversations, cards, activeId = null, showTrack = true, onOpen, onArchive, onRequestRename, unreadIds, awaitingInputIds, context = false, variant = 'panel',
}: ChatListProps) {
  const descriptionPrefix = useId();
  if (conversations.length === 0) return context ? null : <EmptyState variant="compact" icon={<Icon name="chat" />} title="No conversations yet" description="Conversations started here appear in this list." />;

  const listClassName = variant === 'mobile-page' ? `${styles.list} ${styles.mobilePageList}` : styles.list;
  return (
    <ConversationGroups context={context} variant={variant} enabled={onArchive !== undefined || conversations.some(row => row.archivedAt != null)} conversations={conversations} emptyActive={context ? null : <EmptyState variant="compact" icon={<Icon name="chat" />} title="No active conversations" description="Active conversations appear here." />}>
      {shown => {
        const rows = deriveConversationList({ conversations: shown, cards, unreadIds, awaitingInputIds });
        if (context) return <CompanionList rows={rows} activeId={activeId} onOpen={onOpen} onArchive={onArchive} onRequestRename={onRequestRename} descriptionPrefix={descriptionPrefix} />;
        return <ul className={listClassName}>
          {rows.map(({ conversation, activity, name }) => {
            const description = activity === 'working' ? null : activityLabelOf(activity);
            const descriptionId = `${descriptionPrefix}-${encodeURIComponent(conversation.id)}`;
            const active = conversation.id === activeId;
            const trackTitle = conversation.trackTitle;
            const turns = conversation.turns;
            const hasActions = conversation.kind === 'agent';
            return (
              <li key={conversation.id} className={`${styles.item} ${hasActions ? styles.withActions : ''}`}>
                <button
                  type="button"
                  data-nc-role="row"
                  className={`${styles.row} ${active ? styles.rowActive : ''}`}
                  aria-current={active ? 'true' : undefined}
                  aria-label={`Conversation ${name}`
                    + (showTrack && trackTitle !== undefined ? `, on ${trackTitle}` : '')
                    + (turns === undefined ? '' : `, ${turns} turns`)
                    + (activity === 'working' ? ', working' : '')}
                  aria-describedby={description === null ? undefined : descriptionId}
                  onClick={() => onOpen(conversation)}
                >
                  <span className={styles.label}>
                    <ListText tone="group" activity={activity} emphasis={active ? 'selected' : undefined} className={styles.name}>{name}</ListText>
                    {showTrack && trackTitle !== undefined && (
                      <ListText tone="secondary" className={styles.track}>{trackTitle}</ListText>
                    )}
                  </span>
                </button>
                {description !== null && <span hidden id={descriptionId}>{description}</span>}
                {hasActions && <ConversationActions conversation={conversation} onArchive={onArchive} onRequestRename={onRequestRename}
                  className={styles.actions} triggerClassName={variant === 'mobile-page' ? styles.mobileActionButton : undefined} />}
                {activity !== 'quiet' && <span className={styles.statusSlot} aria-hidden="true">
                  <ActivityIndicator state={activity} />
                </span>}
              </li>
            );
          })}
        </ul>;
      }}
    </ConversationGroups>
  );
}

type ConversationRow = ReturnType<typeof deriveConversationList>[number];

type RowActions = Readonly<{
  onArchive: ChatListProps['onArchive'];
  onRequestRename: ChatListProps['onRequestRename'];
}>;

type CompanionActions = RowActions & Readonly<{
  activeId: string | null;
  onOpen: ChatListProps['onOpen'];
  descriptionPrefix: string;
}>;

const INITIAL_CHILDREN = 6;

function CompanionList({ rows, ...actions }: CompanionActions & { rows: readonly ConversationRow[] }) {
  const rootIds = new Set(rows
    .filter(({ conversation }) => conversation.isLead === true || conversation.parentSessionId === undefined)
    .map(({ conversation }) => conversation.id));
  const childrenByParent = new Map<string, ConversationRow[]>();
  const roots = rows.filter(row => {
    const parentId = row.conversation.parentSessionId;
    // Deeper descendants and children whose parent is outside this archive group remain reachable.
    if (rootIds.has(row.conversation.id) || parentId === undefined || !rootIds.has(parentId)) return true;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(row);
    childrenByParent.set(parentId, children);
    return false;
  });
  const branchOrder = (row: ConversationRow) => childrenByParent.get(row.conversation.id)
    ?.reduce<number>((top, child) => Math.min(top, activityOrder[child.activity]), activityOrder[row.activity]) ?? activityOrder[row.activity];
  roots.sort((a, b) => Number(b.conversation.isLead === true) - Number(a.conversation.isLead === true)
    || branchOrder(a) - branchOrder(b));
  return <ul className={styles.companionList}>
    {roots.map(row => {
      const children = childrenByParent.get(row.conversation.id);
      return children === undefined
        ? <li key={row.conversation.id}><CompanionRow row={row} {...actions} /></li>
        : <CompanionBranch key={row.conversation.id} row={row} children={children} {...actions} />;
    })}
  </ul>;
}

function CompanionBranch({ row, children, ...actions }: CompanionActions & { row: ConversationRow; children: readonly ConversationRow[] }) {
  const branchId = useId();
  const activeChildIds = new Set(children.flatMap(({ conversation, activity }) =>
    activityOrder[activity] <= activityOrder.working ? [conversation.id] : []));
  const [previousActiveChildIds, setPreviousActiveChildIds] = useState(activeChildIds);
  const [expanded, setExpanded] = useState(activeChildIds.size > 0);
  const [showAll, setShowAll] = useState(false);
  const newlyActive = [...activeChildIds].some(id => !previousActiveChildIds.has(id));
  if (newlyActive || activeChildIds.size !== previousActiveChildIds.size) {
    setPreviousActiveChildIds(activeChildIds);
    if (newlyActive) setExpanded(true);
  }
  const ordered = children.toSorted((a, b) => activityOrder[a.activity] - activityOrder[b.activity]);
  const childActivity = ordered[0].activity;
  const bubbledFromChild = !expanded && activeChildIds.size > 0
    && activityOrder[childActivity] < activityOrder[row.activity];
  const childActivityTitle = bubbledFromChild ? `Active in child: ${ordered[0].name}` : undefined;
  const activity = bubbledFromChild ? childActivity : row.activity;
  const visibleLimit = Math.max(INITIAL_CHILDREN, activeChildIds.size);
  const visible = showAll ? ordered : ordered.slice(0, visibleLimit);
  const hiddenCount = ordered.length - visibleLimit;
  return <li>
    <CompanionRow row={row} activity={activity} childActivityTitle={childActivityTitle} count={expanded ? undefined : children.length}
      disclosure={<ContextBranchToggle label={`Child conversations for ${row.name}`} title={childActivityTitle} controls={branchId} expanded={expanded}
        onToggle={() => setExpanded(!expanded)} />} {...actions} />
    <ul className={styles.companionList} id={branchId} hidden={!expanded}>
      {expanded && visible.map(child => <li key={child.conversation.id}>
        <CompanionRow row={child} child {...actions} />
      </li>)}
      {expanded && hiddenCount > 0 && <ContextMoreRow label={showAll ? 'Show fewer' : `Show ${hiddenCount} more`} onClick={() => setShowAll(!showAll)} />}
    </ul>
  </li>;
}

function CompanionRow({ row, activeId, onOpen, onArchive, onRequestRename, descriptionPrefix, child, count, disclosure, childActivityTitle, activity = row.activity }: CompanionActions & {
  row: ConversationRow;
  child?: boolean;
  count?: number;
  disclosure?: ReactNode;
  childActivityTitle?: string;
  activity?: ActivityState;
}) {
  const { conversation, name } = row;
  const active = conversation.id === activeId;
  const primary = conversation.isLead === true;
  const role = primary ? 'Primary' : CONVERSATION_KIND_LABEL[conversation.kind];
  const description = [name === role ? null : role, childActivityTitle ?? (activity === 'working' ? null : activityLabelOf(activity))].filter(Boolean).join(' · ');
  const descriptionId = `${descriptionPrefix}-${encodeURIComponent(conversation.id)}`;
  const suffix = childActivityTitle !== undefined ? 'Child active' : primary ? (count === undefined ? 'Primary' : `Primary · ${count}`) : count;
  return <ContextConversationItem conversation={conversation} onArchive={onArchive} onRequestRename={onRequestRename}
    icon={primary ? 'primary' : 'chat'} label={name} companion={{ child, disclosure, suffix, activity }}
    trailing={activity === 'quiet' ? undefined : <ActivityIndicator state={activity} />}
    selected={active} buttonProps={{
      'aria-label': `Conversation ${name}${row.activity === 'working' ? ', working' : ''}`,
      'aria-current': active ? 'true' : undefined,
      'aria-describedby': description ? descriptionId : undefined,
      title: childActivityTitle ?? `${role}: ${name}`,
      onClick: () => onOpen(conversation),
    }} metadata={description ? <span hidden id={descriptionId}>{description}</span> : undefined} />;
}

function ConversationActions({ conversation, className, triggerClassName, ...actions }: RowActions & Readonly<{
  conversation: Conversation;
  className?: string;
  triggerClassName?: string;
}>) {
  const { pending, menu, copied, feedback } = useConversationMenu(conversation, actions);
  return <>
    <div className={className}>
      <DropdownMenu placement="below" alignment="end" button={{
        label: `Actions for conversation: ${conversationDisplayTitle(conversation)}`, title: copied || undefined,
        icon: <Icon name={copied ? 'check' : 'more'} size="sm" />,
        isIconOnly: true, variant: 'ghost', size: 'sm', isDisabled: pending, className: triggerClassName,
      }}>
        {menu}
      </DropdownMenu>
    </div>
    {feedback}
  </>;
}


function useArchiveAction(conversation: Conversation, onArchive: ((cardId: string, archived: boolean) => Promise<void>) | undefined) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archived = conversation.archivedAt != null;
  const change = async () => {
    if (pending) return;
    setPending(true); setError(null);
    try { await onArchive?.(conversation.id, !archived); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not update this conversation. Try again.'); }
    finally { setPending(false); }
  };
  return { pending, error, change };
}

function useConversationMenu(conversation: Conversation, { onArchive, onRequestRename }: RowActions) {
  const archive = conversation.isLead ? undefined : onArchive;
  const { pending, error, change } = useArchiveAction(conversation, archive);
  const copy = useConversationCopy(conversation, pending);
  const menu = conversation.kind !== 'agent' ? undefined : <>
    {onRequestRename !== undefined && <DropdownMenuItem label="Rename conversation"
      isDisabled={pending} onClick={() => onRequestRename(conversation)} />}
    {copy.menu}
    {archive !== undefined && <DropdownMenuItem label={conversation.archivedAt != null ? 'Restore conversation' : 'Archive conversation'}
      isDisabled={pending} onClick={() => { void change(); }} />}
  </>;
  const copied = copy.status === 'Copied' ? copy.status : '';
  const failure = copy.status === 'Copy failed' ? copy.status : error;
  const feedback = <>
    <VisuallyHidden role="status">{copied}</VisuallyHidden>
    {failure !== null && <p role="alert" className={styles.archiveError}>{failure}</p>}
  </>;
  return { pending, menu, copied, feedback };
}

/** ContextItem owns the row geometry. Both list renderers share the same actions. */
function ContextConversationItem({ conversation, onArchive, onRequestRename, ...props }: React.ComponentProps<typeof ContextItem> & RowActions & Readonly<{
  conversation: Conversation;
}>) {
  const { menu, copied, feedback } = useConversationMenu(conversation, { onArchive, onRequestRename });
  return <>
    <ContextItem {...props} menuLabel={`Actions for conversation: ${conversationDisplayTitle(conversation)}`} menu={menu}
      companion={{ ...props.companion, suffix: copied || props.companion?.suffix }} />
    {feedback}
  </>;
}
