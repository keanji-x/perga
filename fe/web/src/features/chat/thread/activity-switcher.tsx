import { activityLabelOf, type TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { byPrimaryThenRecency, conversationDisplayTitle, type Conversation } from '../../../../../core/domain/conversation.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { Popover } from '../../../ui/popover/public.tsx';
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
  const topState = otherSources[0]?.state;
  const located = new Set(otherSources.flatMap(({ target }) => target.kind === 'conversation' ? [target.sessionId] : []));
  const remaining = active.filter(row => !located.has(row.id)).sort(byPrimaryThenRecency);
  const needsYou = otherSources.filter(source => source.state !== 'working');
  const running = otherSources.filter(source => source.state === 'working');
  const choices = (title: string, sources: readonly TrackActivitySource[]) => sources.length === 0 ? null : (
    <div role="group" aria-label={title} className={styles.group}>
      <p className={styles.eyebrow}>{title}</p>
      {sources.map(source => <button key={source.id} type="button" className={styles.row} onClick={() => {
        setOpen(false);
        onReveal(source);
      }}>
        <span className={styles.rowIcon} aria-hidden="true"><ActivityIndicator state={source.state} /></span>
        <span className={styles.rowText}>
          <span className={styles.label}>{source.label}</span>
          <span className={styles.reason}>{source.reason}</span>
        </span>
      </button>)}
    </div>
  );
  return <Popover label="Conversations and activity" placement="below" alignment="end" width={280} hasCloseButton={false}
    isOpen={open} onOpenChange={setOpen} content={<div className={styles.groups}>
      {choices('Needs you', needsYou)}
      {choices('Running', running)}
      {remaining.length > 0 && <div role="group" aria-label="Conversations" className={styles.group}>
        <p className={styles.eyebrow}>Conversations</p>
        {remaining.map(row => <button key={row.id} type="button" className={styles.row}
          aria-current={row.id === currentId ? 'true' : undefined} onClick={() => {
            setOpen(false);
            if (row.id !== currentId) onSelect(row);
          }}>
          <span className={styles.rowIcon} aria-hidden="true"><Icon name={row.id === currentId ? 'check' : 'chat'} size="sm" /></span>
          <span className={styles.label}>{conversationDisplayTitle(row, trackTitle ?? row.trackTitle ?? (row.isLead === true ? 'Primary' : undefined))}</span>
        </button>)}
      </div>}
    </div>}>
    <button type="button" className={styles.trigger} aria-label={topState === undefined ? 'Switch conversation'
      : `Switch conversation, ${otherSources.length} active · ${activityLabelOf(topState)}`}>
      {topState === undefined ? <Icon name="chat" size="sm" /> : <>
        <ActivityIndicator state={topState} />
        <span className={styles.count}>{otherSources.length}</span>
      </>}
      <Icon name="chevron-down" size="sm" />
    </button>
  </Popover>;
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
