import { memo, useCallback, useMemo } from 'react';
import { InlineCode } from '../../../ui/code/inline.tsx';
import type { ConversationActivity } from '../../../../../core/domain/conversation.ts';
import { ToolCallGroup, withDetailOpen, type ExecutionCall, type ToolCallGroupUi } from './activity-groups.tsx';
import type { ThreadReadingView } from './reading-view.tsx';
import styles from './activity-groups.module.css';

/** Single quiet-sync activities keep their existing inline rendering, without a fresh array prop. */
export const ActivityRun = memo(function ActivityRun({ activities, entry, ui, updateGroup, live, showMotion }: {
  activities: readonly ConversationActivity[] | ConversationActivity;
  entry: string;
  ui: ToolCallGroupUi;
  updateGroup: ThreadReadingView['updateGroup'];
  live: boolean;
  showMotion: boolean;
}) {
  const calls = useMemo(() => 'author' in activities ? [toolCallOf(activities, live)] : activities.map(activity => toolCallOf(activity, live)), [activities, live]);
  const onExpandedChange = useCallback((expanded: boolean) => {
    updateGroup(entry, previous => previous.expanded === expanded ? previous : { ...previous, expanded });
  }, [entry, updateGroup]);
  const onDetailOpenChange = useCallback((key: string, open: boolean) => {
    updateGroup(entry, previous => withDetailOpen(previous, key, open));
  }, [entry, updateGroup]);
  return <ToolCallGroup calls={calls} entry={entry} ui={ui} onExpandedChange={onExpandedChange}
    onDetailOpenChange={onDetailOpenChange} live={live} showMotion={showMotion} />;
});

function toolCallOf(activity: ConversationActivity, live: boolean): ExecutionCall {
  const body = [activity.detail, activity.content].filter(Boolean).join('\n\n');
  return {
    key: activity.id,
    name: !live && activity.state === 'running' ? `${activity.verb} · Completion unconfirmed` : activity.verb,
    target: activity.target ?? undefined,
    status: activity.state === 'done' ? 'complete' : activity.state === 'failed' ? 'error' : 'running',
    durationMs: activity.durationMs,
    errorMessage: activity.detail ?? undefined,
    detail: body === '' ? undefined : <div className={styles.detail} data-nc-detail={activity.id}><InlineCode>{body}</InlineCode></div>,
  };
}
