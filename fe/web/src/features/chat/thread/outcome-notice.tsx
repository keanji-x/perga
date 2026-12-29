import type { SessionItemsPageDto, SessionTurnDto } from '../../../../../core/api/perga-v1.ts';
import type { CurrentConversationOutcome } from '../../../../../core/domain/conversation-display.ts';
import type { ConversationTurnOutcome } from '../../../../../core/domain/conversation.ts';
import { confirmedTurnStatus, turnCompletedClock, type ConfirmedTurnStatus } from '../../../../../core/domain/conversation-meta.ts';
import { ThreadStatusNotice, type CopyResponseAction, type ResponseAction } from './status-notice.tsx';
import { useRunningElapsedMs } from './running-clock.ts';
import styles from './thread.module.css';

/** One plain sentence for provider error codes a reader can act on; every other code is shown as received. */
const FAILURE_HINTS: Readonly<Record<string, string>> = Object.freeze({
  contextWindowExceeded: 'The conversation no longer fits in the model’s context window.',
  usageLimitExceeded: 'The usage limit for this account has been reached.',
  rateLimitExceeded: 'Requests are being rate-limited; try again in a moment.',
  serverOverloaded: 'The model provider is overloaded; try again in a moment.',
});

type RuntimeTasksProp = SessionItemsPageDto['runtimeTasks']
  | readonly NonNullable<SessionItemsPageDto['runtimeTasks']>[number][];

function runtimePhaseLabel(runtimeStatus: SessionItemsPageDto['runtimeStatus'] | undefined): string | null {
  if (runtimeStatus?.kind !== 'running') return null;
  switch (runtimeStatus.phase) {
    case 'thinking': return 'Thinking';
    case 'responding': return 'Responding';
    case 'waiting_model': return 'Waiting for model';
    case 'compacting': return 'Compacting…';
    case 'tool': {
      const toolName = runtimeStatus.toolName?.trim();
      return toolName ? `Tool: ${toolName}` : null;
    }
    default: return null;
  }
}

export function activeBackgroundTaskCount(runtimeTasks: RuntimeTasksProp | undefined): number {
  return runtimeTasks?.filter(task => !task.ambient
    && (task.status === 'running' || task.status === 'pending' || task.status === 'paused')).length ?? 0;
}

function terminalStatusHeading(status: ConfirmedTurnStatus): string | null {
  return status === 'completed' ? null : status === 'interrupted' ? 'Stopped' : 'Turn failed';
}

/** The current Turn line combines the server's lastTurn with live runtime phase and background task liveness. */
export function CurrentStatusNotice({ lastTurn, lastActivityAtMs, runtimeStatus, runtimeTasks, messageActions = 'all', copyAction, regenerateAction, detailsExpanded, onDetailsExpandedChange, leading }: {
  leading?: import('react').ReactNode;
  lastTurn: SessionTurnDto | null;
  lastActivityAtMs?: number | null;
  runtimeStatus?: SessionItemsPageDto['runtimeStatus'];
  runtimeTasks?: RuntimeTasksProp;
  messageActions?: 'all' | 'copy-only';
  copyAction: CopyResponseAction | null;
  regenerateAction: ResponseAction | null;
  detailsExpanded?: boolean;
  onDetailsExpandedChange?: (expanded: boolean) => void;
}) {
  const startedAtMs = lastTurn?.status === 'running' ? lastTurn.startedAtMs : null;
  const elapsed = useRunningElapsedMs(startedAtMs);
  const phaseLabel = runtimePhaseLabel(runtimeStatus);
  const runtimeRunning = runtimeStatus?.kind === 'running';
  const backgroundTasks = activeBackgroundTaskCount(runtimeTasks);
  const hasIdleActivity = runtimeStatus?.kind === 'idle' && runtimeStatus.idleActivity != null;
  const running = lastTurn?.status === 'running' || runtimeRunning;
  const spoken = running && phaseLabel === null
    ? (runtimeStatus?.phase === 'tool' ? 'Tool running' : 'Working…')
    : undefined;

  if (lastTurn === null) {
    if (!runtimeRunning && backgroundTasks === 0 && !hasIdleActivity) return null;
    const heading = phaseLabel ?? (backgroundTasks > 0
      ? `${backgroundTasks} background tasks`
      : hasIdleActivity ? 'Recent background activity' : null);
    const details = phaseLabel !== null && backgroundTasks > 0
      ? [`${backgroundTasks} background tasks`]
      : undefined;
    return <ThreadStatusNotice messageActions={messageActions}
      heading={heading} spoken={spoken} details={details} leading={runtimeRunning || backgroundTasks > 0 ? leading : undefined}
      clock={{ elapsedMs: null, timestamp: null }}
      copyAction={null} regenerateAction={null} />;
  }

  const status = lastTurn.status;
  const terminal = confirmedTurnStatus(status);
  const heading = status === 'running' ? phaseLabel
    : terminal !== undefined ? terminalStatusHeading(terminal) : 'Turn outcome unconfirmed';
  const details: string[] = [];
  if (startedAtMs != null && elapsed != null && lastActivityAtMs != null) {
    const seconds = Math.floor((startedAtMs + elapsed - lastActivityAtMs) / 1000);
    if (seconds >= 30) details.push(`quiet ${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`}`);
  }
  if (status !== 'running' && phaseLabel !== null) details.push(phaseLabel);
  if (backgroundTasks > 0) details.push(`${backgroundTasks} background tasks`);
  else if (status !== 'running' && hasIdleActivity) details.push('Recent background activity');
  const clock = status === 'running' ? { elapsedMs: elapsed, timestamp: null } : turnCompletedClock(lastTurn);
  return <ThreadStatusNotice messageActions={messageActions} detailsExpanded={detailsExpanded} onDetailsExpandedChange={onDetailsExpandedChange}
    heading={heading} spoken={spoken} details={details.length > 0 ? details : undefined}
    leading={running ? leading : undefined}
    tone={status === 'failed' ? 'error' : status === 'unknown' || status === 'interrupted' ? 'warning' : 'neutral'}
    clock={clock}
    outcome={terminal} copyAction={copyAction} regenerateAction={terminal === undefined ? null : regenerateAction}>
    {lastTurn.errorText ? <p className={styles.outcomeReason}>{lastTurn.errorText}</p> : undefined}
  </ThreadStatusNotice>;
}

/** Persisted Perga turns keep their own completion bar when later turns begin or history reloads. */
export function HistoricalTurnStatusNotice({ turn, detailsExpanded, onDetailsExpandedChange }: {
  turn: SessionTurnDto;
  detailsExpanded?: boolean;
  onDetailsExpandedChange?: (expanded: boolean) => void;
}) {
  const terminal = confirmedTurnStatus(turn.status);
  if (terminal === undefined) return null;
  const heading = terminalStatusHeading(terminal);
  return <ThreadStatusNotice historical detailsExpanded={detailsExpanded} onDetailsExpandedChange={onDetailsExpandedChange}
    heading={heading}
    tone={terminal === 'failed' ? 'error' : terminal === 'interrupted' ? 'warning' : 'neutral'}
    clock={turnCompletedClock(turn)}
    outcome={terminal}>
    {turn.errorText ? <p className={styles.outcomeReason}>{turn.errorText}</p> : undefined}
  </ThreadStatusNotice>;
}

/** Imported outcomes remain at their historical position, with no execution actions. */
export function HistoricalOutcomeNotice({ outcome }: { outcome: ConversationTurnOutcome }) {
  return <ThreadStatusNotice historical ariaLabel="Imported historical response" heading={`Imported history · ${outcomeHeading(outcome.status)}`}
    tone={outcome.status === 'failed' ? 'error' : outcome.status === 'interrupted' ? 'warning' : 'neutral'} outcome={outcome.status} clock={{ elapsedMs: outcome.elapsedMs,
      timestamp: Number.isFinite(outcome.atMs) ? { kind: 'finished', atMs: outcome.atMs } : null }}>
    {outcome.status === 'completed' ? undefined : <OutcomeDetails outcome={outcome} canContinue={false} />}
  </ThreadStatusNotice>;
}
function outcomeHeading(status: ConversationTurnOutcome['status']): string {
  return status === 'completed' ? 'Completed' : status === 'interrupted' ? 'Interrupted' : 'Failed';
}

/** Recorded diagnostics stay readable even when a run query cannot confirm current execution. */
function OutcomeDetails({ outcome, canContinue }: { outcome: CurrentConversationOutcome; canContinue: boolean }) {
  if (outcome.status === 'completed') return null;
  const hasReason = outcome.text !== undefined && outcome.text.trim() !== '';
  const hint = outcome.status === 'failed' ? outcomeHintText(outcome.code, outcome.rawStatus) : null;
  return <>
    {hasReason && <p className={styles.outcomeReason} data-nc-turn-outcome-message="" title={outcome.message}>{outcome.text}</p>}
    {hint !== null && <p className={styles.outcomeReason} data-nc-turn-outcome-hint="">{hint}</p>}
    {!hasReason && hint === null && <p className={styles.outcomeReason} data-nc-turn-outcome-fallback="">
      {outcome.status === 'failed' ? 'No failure details are available.' : 'No interruption details are available.'}
    </p>}
    {canContinue && <p className={styles.outcomeGuidance} data-nc-interruption-guidance="">Send a message to continue.</p>}
  </>;
}

function outcomeHintText(code: string | undefined, rawStatus: string | undefined): string | null {
  const hint = code === undefined || code.trim() === '' ? null : (FAILURE_HINTS[code] ?? code);
  return hint ?? (rawStatus === undefined ? null : `Ended with status “${rawStatus}”`);
}
