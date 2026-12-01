import { activityLabelOf, type CardActivity, type TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { deriveConversationList } from '../../../../../core/view/conversation-list.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { conversationDisplayTitle, type Conversation } from '../../../../../core/domain/conversation.ts';
import { formatCompactAge } from '../../../../../core/domain/relative-time.ts';
import { Dialog } from '../../../ui/dialog/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import styles from './conversation-switcher-sheet.module.css';

export type ConversationSwitcherSheetProps = Readonly<{
  open: boolean;
  onClose: () => void;
  conversations: readonly Conversation[];
  cards: Readonly<Record<string, CardActivity>>;
  unreadIds?: ReadonlySet<string>;
  activitySources?: readonly TrackActivitySource[];
  selectedId: string | null;
  onSelect: (conversation: Conversation) => void;
  onNew?: () => void;
  trackTitle?: string;
}>;

/** Bottom-sheet conversation switcher built on the shared ui/dialog modal contract. */
export function ConversationSwitcherSheet({
  open,
  onClose,
  conversations,
  selectedId,
  cards,
  unreadIds,
  activitySources,
  onSelect,
  onNew,
  trackTitle,
}: ConversationSwitcherSheetProps) {
  const reasons = new Map<string, TrackActivitySource>();
  const pendingCards: Record<string, CardActivity> = { ...cards };
  for (const source of activitySources ?? []) {
    const { target } = source;
    if (target.kind === 'conversation' && !reasons.has(target.sessionId)) {
      reasons.set(target.sessionId, source);
      pendingCards[target.sessionId] ??= source.state === 'attention' ? 'input' : source.state;
    }
  }
  const shownRows = conversations.filter((row) =>
    row.archivedAt == null || (reasons.get(row.id)?.state ?? 'working') !== 'working');
  const sorted = deriveConversationList({
    conversations: shownRows, cards: pendingCards, unreadIds, order: 'activity-first',
  });
  const now = Date.now();

  return (
    <Dialog
      purpose="info"
      origin={{ kind: 'surface-center' }}
      placement="bottom"
      flush
      hideTitleRow
      open={open}
      title="Switch conversation"
      onClose={onClose}
    >
      <div className={styles.sheet}>
        <div className={styles.handleBar} aria-hidden="true">
          <span className={styles.handlePill} />
        </div>
        <header className={styles.header}>
          <div className={styles.headerText}>
            <h2 className={styles.title}>Switch conversation</h2>
            {trackTitle !== undefined && <p className={styles.subtitle}>{trackTitle}</p>}
          </div>
          <button type="button" className={styles.closeButton} aria-label="Close switcher" onClick={onClose}>
            <Icon name="close" size="sm" />
          </button>
        </header>

        <div className={styles.body}>
          <section className={styles.section} aria-label="This track">
            <h3 className={styles.sectionTitle}>This track</h3>
            <ul className={styles.groupCard}>
              {sorted.map(({ conversation: row, activity }) => {
                const selected = row.id === selectedId;
                const role = row.isLead === true ? 'Primary' : 'Collaborator';
                const name = conversationDisplayTitle(row, trackTitle);
                const source = reasons.get(row.id);
                const reason = source?.state === activity ? source.reason : activityLabelOf(activity);
                const age = formatCompactAge(row.updatedAt, now);
                return (
                  <li key={row.id} className={`${styles.groupItem} ${selected ? styles.groupItemSelected : ''}`}>
                    <button
                      type="button"
                      className={styles.rowButton}
                      aria-current={selected ? 'true' : undefined}
                      aria-label={row.isLead === true ? `${role}: ${name}${age === '' ? '' : ` · ${age}`}${reason === null ? '' : ` · ${reason}`}` : undefined}
                      onClick={() => {
                        onSelect(row);
                        onClose();
                      }}
                    >
                      <span className={styles.rowIcon} aria-hidden="true">
                        {activity === 'quiet' ? <Icon name={row.isLead === true ? 'primary' : 'chat'} size="sm" />
                          : <ActivityIndicator state={activity} />}
                      </span>
                      <span className={styles.rowBody}>
                        <span className={styles.rowTitle}>{name}</span>
                        <span className={styles.rowMeta}>
                          {role}{age !== '' ? ` · ${age}` : ''}{reason !== null ? ` · ${reason}` : ''}
                        </span>
                      </span>
                      {selected && (
                        <span className={styles.checkIcon} aria-hidden="true">
                          <Icon name="check" size="sm" />
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {onNew !== undefined && (
            <button
              type="button"
              className={styles.newButton}
              onClick={() => {
                onClose();
                onNew();
              }}
            >
              <Icon name="plus" size="sm" />
              <span>New conversation</span>
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
