import { activityLabelOf, sourceWorkingKind, type TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { byPrimaryThenRecency, conversationDisplayTitle, type Conversation } from '../../../../../core/domain/conversation.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { DrawerSwitcher, DrawerSwitcherGroup, DrawerSwitcherRow } from '../../../ui/drawer/header-controls.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import styles from './activity-switcher.module.css';

export type ActivitySwitcherProps = Readonly<{
  conversations: readonly Conversation[];
  currentId: string;
  otherSources: readonly TrackActivitySource[];
  trackTitle?: string;
  onSelect: (conversation: Conversation) => void;
  onReveal: (source: TrackActivitySource) => void;
}>;

export function ActivitySwitcher({ conversations, currentId, otherSources, trackTitle, onSelect, onReveal }: ActivitySwitcherProps) {
  const [open, setOpen] = useState(false);
  const active = conversations.filter(row => row.archivedAt == null);
  if (active.length < 2 && otherSources.length === 0) return null;
  const top = otherSources[0];
  const topKind = top && sourceWorkingKind(top.kind);
  const located = new Set(otherSources.flatMap(({ target }) => target.kind === 'conversation' ? [target.sessionId] : []));
  const remaining = active.filter(row => !located.has(row.id)).sort(byPrimaryThenRecency);
  const needsYou = otherSources.filter(source => source.state !== 'working');
  const running = otherSources.filter(source => source.state === 'working' && source.kind !== 'task_waiting');
  const watches = otherSources.filter(source => source.kind === 'task_waiting');
  const choices = (title: string, sources: readonly TrackActivitySource[]) => sources.length === 0 ? null : (
    <DrawerSwitcherGroup title={title}>
      {sources.map(source => (
        <DrawerSwitcherRow
          key={source.id}
          icon={<ActivityIndicator state={source.state} workingKind={sourceWorkingKind(source.kind)} />}
          label={source.label}
          secondary={source.reason}
          onClick={() => {
            setOpen(false);
            onReveal(source);
          }}
        />
      ))}
    </DrawerSwitcherGroup>
  );
  return (
    <DrawerSwitcher
      label="Conversations and activity"
      width={280}
      isOpen={open}
      onOpenChange={setOpen}
      triggerLabel={top === undefined ? 'Switch conversation'
        : `Switch conversation, ${otherSources.length} active · ${activityLabelOf(top.state, topKind)}`}
      leading={top === undefined ? <Icon name="chat" size="sm" /> : <ActivityIndicator state={top.state} workingKind={topKind} />}
      count={top === undefined ? undefined : otherSources.length}
    >
      {choices('Needs you', needsYou)}
      {choices('Running', running)}
      {choices('Watching', watches)}
      {remaining.length > 0 && (
        <DrawerSwitcherGroup title="Conversations">
          {remaining.map(row => (
            <DrawerSwitcherRow
              key={row.id}
              icon={<Icon name={row.id === currentId ? 'check' : 'chat'} size="sm" />}
              label={conversationDisplayTitle(row, trackTitle ?? row.trackTitle ?? (row.isLead === true ? 'Primary' : undefined))}
              current={row.id === currentId}
              onClick={() => {
                setOpen(false);
                if (row.id !== currentId) onSelect(row);
              }}
            />
          ))}
        </DrawerSwitcherGroup>
      )}
    </DrawerSwitcher>
  );
}

export function CrossSessionAttention({ sources, onReveal }: Readonly<{
  sources: readonly TrackActivitySource[];
  onReveal: ActivitySwitcherProps['onReveal'];
}>) {
  const waiting = sources.filter(source => source.state !== 'working');
  const source = waiting[0];
  if (source === undefined) return null;
  const text = `${source.label} · ${source.reason}`;
  return <div className={styles.attentionBar} data-nc-tone={source.state} data-nc-cross-session-attention="">
    <ActivityIndicator state={source.state} />
    <span className={styles.barText} title={text}>{text}</span>
    {waiting.length > 1 && <span className={styles.count} aria-label={`${waiting.length - 1} more`}>+{waiting.length - 1}</span>}
    <button type="button" className={styles.switch} onClick={() => onReveal(source)}>Switch</button>
  </div>;
}
