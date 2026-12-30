import { Banner } from '../../../ui/banner/public.tsx';
// Queued conversation inputs follow the current status using the existing chat controls.
import { useLayoutEffect, useRef } from 'react';
import type { PendingQueueEntry } from '../../../../../core/domain/conversation.ts';
import type { PlannerQueueWriteOutcome } from '../../../../../core/domain/conversation-commands.ts';
import { queueEntryIsAccounted, type QueueDisplayAccounting, type PendingQueueSend } from '../../../../../core/domain/conversation-outbox.ts';
import type { PergaRef } from '../../../../../core/domain/perga-ref.ts';
import { MessageImages } from './message-images.tsx';
import { OutgoingMessage } from './outgoing-message.tsx';
import { MessageActions } from './message-actions.tsx';
import { useCompactViewport } from '../../../ui/viewport/public.ts';
import { useState } from '../../../ui/state/public.ts';
import { SizeMotion } from '../../../ui/motion/size.tsx';
import { CollapsePresence } from '../../../ui/motion/collapse.tsx';
import styles from './pending-queue.module.css';
import threadStyles from './thread.module.css';

export type PendingQueueProps = Readonly<{
  entries: readonly PendingQueueEntry[];
  /** Canonical Human and System references, including bodies outside the loaded history page. */
  pendingInputCount: number;
  /** Declared versioned carriers/suppression cover only departed rows; alive rows retain their controls. */
  queueDisplayAccounting: QueueDisplayAccounting;
  sending?: readonly PendingQueueSend[];
  overflow: number;
  busy: boolean;
  onDelete: (entry: PendingQueueEntry) => Promise<PlannerQueueWriteOutcome>;
  /** Includes the existing departing-row lifetime so an empty view cannot reposition its exit. */
  onPresenceChange?: (present: boolean) => void;
  onSteer?: (entry: PendingQueueEntry) => Promise<PlannerQueueWriteOutcome>;
  onOpenRef?: (ref: PergaRef) => void;
}>;
const NO_SENDS: readonly PendingQueueSend[] = Object.freeze([]);
/** The last refusal and which entry it was about. A `stale` refusal carries the revision the server reported, and the next write uses it: a retry re-sending `entry.rev` is guaranteed to lose again. */
type Refusal = Readonly<{ entryId: string; outcome: PlannerQueueWriteOutcome }>;

/** What a refusal says. */
function noticeText(outcome: PlannerQueueWriteOutcome): string | null {
  if (outcome.kind === 'stale') {
    return 'This message changed before your change could be applied, so nothing '
      + 'happened to it. It now reads as shown; try again if you still want to.';
  }
  if (outcome.kind === 'gone') {
    /* Not "already sent": another actor removing it produces the same answer, and the server does not say which. */
    return 'This message is no longer in the queue — it has either been sent or '
      + 'been removed somewhere else, and the server does not say which.';
  }
  if (outcome.kind === 'not_running') {
    return 'This message is still queued for a follow-up turn.';
  }
  if (outcome.kind === 'unanswered') {
    return 'The assistant did not answer in time, so it is not known whether this message '
      + 'reached the current turn. It stays queued and will go with the next turn; '
      + 'if it did reach this one, it will also show up in the conversation.';
  }
  if (outcome.kind === 'failed') return outcome.message;
  return null;
}

function noticeHeading(outcome: PlannerQueueWriteOutcome): string {
  if (outcome.kind === 'stale') return 'Nothing happened';
  if (outcome.kind === 'gone') return 'No longer in the queue';
  if (outcome.kind === 'not_running') return 'Still queued';
  if (outcome.kind === 'unanswered') return 'Still queued — not confirmed';
  return 'Could not be changed';
}

/** `stale` is a race the reader can win by trying again; `gone` has nothing to retry; `not_running` has nothing to do;
 * `unanswered` is a doubt the reader should hold (the message may be said twice), so a warning like `stale`; `failed` is the server refusing. */
function noticeStatus(outcome: PlannerQueueWriteOutcome): 'warning' | 'info' | 'error' {
  if (outcome.kind === 'stale' || outcome.kind === 'unanswered') return 'warning';
  if (outcome.kind === 'gone' || outcome.kind === 'not_running') return 'info';
  return 'error';
}


export function PendingQueue({ entries, pendingInputCount, queueDisplayAccounting, sending = NO_SENDS, overflow, busy, onDelete, onPresenceChange, onSteer, onOpenRef }: PendingQueueProps) {
  const mobile = useCompactViewport();
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [writing, setWriting] = useState(false);
  const writeLease = useRef(false);
  const [snapshot, setSnapshot] = useState(() => ({ source: entries, queueDisplayAccounting, rows: entries }));
  if (snapshot.source !== entries || snapshot.queueDisplayAccounting !== queueDisplayAccounting) {
    const activeIds = new Set(entries.map(entry => entry.entry_id));
    // Active rows follow server order. Only departing ghosts retain their old neighbor.
    const rows = [...entries];
    snapshot.rows.forEach((row, index) => {
      if (activeIds.has(row.entry_id) || queueEntryIsAccounted(queueDisplayAccounting, row)) return;
      const next = snapshot.rows.slice(index + 1).find(candidate => activeIds.has(candidate.entry_id));
      const position = next === undefined ? rows.length : rows.findIndex(candidate => candidate.entry_id === next.entry_id);
      rows.splice(position, 0, row);
    });
    setSnapshot({ source: entries, queueDisplayAccounting, rows });
  }
  const root = useRef<HTMLElement>(null);
  const [focus, requestFocus] = useState<Readonly<{ kind: 'button' | 'header'; id: string }> | null>(null);
  useLayoutEffect(() => {
    if (focus === null) return;
    const row = [...(root.current?.querySelectorAll<HTMLElement>('[data-nc-pending-entry]') ?? [])]
      .find(row => row.dataset.ncPendingEntry === focus.id);
    const target = focus.kind === 'button' ? row?.querySelector<HTMLElement>('[aria-label="Edit queued message"]') : undefined;
    target?.focus({ preventScroll: true });
    if (target === undefined || document.activeElement !== target) root.current?.focus({ preventScroll: true });
  }, [focus]);
  const blocked = busy || writing;
  const ids = new Set(entries.map(entry => entry.entry_id));
  const count = entries.length + sending.length + overflow + pendingInputCount;
  const retained = snapshot.rows.length > 0;
  const visible = count > 0 || retained;
  useLayoutEffect(() => { onPresenceChange?.(visible); }, [onPresenceChange, visible]);
  const run = async (entry: PendingQueueEntry, action: () => Promise<PlannerQueueWriteOutcome>) => {
    if (blocked || writeLease.current) return;
    writeLease.current = true;
    setWriting(true); setRefusal(null);
    try {
      const outcome = await action();
      if (outcome.kind !== 'done') setRefusal({ entryId: entry.entry_id, outcome });
      else requestFocus({ kind: 'header', id: '' });
    } catch (error) {
      setRefusal({ entryId: entry.entry_id, outcome: { kind: 'failed', message: error instanceof Error ? error.message : 'Could not change this message.' } });
    } finally { writeLease.current = false; setWriting(false); }
  };
  return <SizeMotion motionKey={visible}>
    {visible && <section ref={root} className={styles.queue} data-nc-pending-queue="" aria-label="Queued messages" tabIndex={-1}>
      <div className={styles.list}>
          {snapshot.rows.map(entry => {
            const isEditing = false;
            const alive = ids.has(entry.entry_id);
            const failed = refusal?.entryId === entry.entry_id ? refusal.outcome : null;
            const canWithdraw = entry.state === undefined || entry.state === 'waiting' || entry.state === 'unconfirmed';
            const current = failed?.kind === 'stale' ? { ...entry, text: failed.text, rev: failed.rev } : entry;
            const senderId = current.author_session_id;
            return <CollapsePresence key={entry.entry_id} present={alive || isEditing} onExited={() => {
              setSnapshot(previous => ({ ...previous, rows: previous.rows.filter(row => row.entry_id !== entry.entry_id) }));
            }}>
              <SizeMotion motionKey={isEditing}><div className={styles.rowSpace}><div className={styles.row} data-nc-pending-entry={alive || isEditing ? entry.entry_id : undefined}>
                <div className={styles.content}>
                  <div className={styles.line}>
                    <div data-nc-pending-entry-text="">
                      {(current.text !== '' || !current.attachments?.length) && <OutgoingMessage speaker="unknown" text={current.text} mobile={mobile} edited={isEditing} onOpenRef={onOpenRef} />}
                      {current.attachments?.length ? <MessageImages attachments={current.attachments} /> : null}
                    </div>
                    {current.author_label && <p className={threadStyles.queuedNote}>
                      {senderId !== undefined && onOpenRef !== undefined
                        ? <button type="button" className={threadStyles.authorLink} onClick={() => onOpenRef({ kind: 'session', sessionId: senderId })}>{current.author_label}</button>
                        : current.author_label}
                    </p>}
                    <div className={styles.actions}>
                      <MessageActions label="Queued message actions" actions={[
                        { id: 'undo', kind: 'undo', label: 'Withdraw', tooltip: 'Withdraw this queued message.', disabled: blocked || isEditing || !canWithdraw,
                          run: () => { void run(current, () => onDelete(current)); } },
                        ...(onSteer === undefined || (current.state !== undefined && current.state !== 'waiting') ? [] : [{ id: 'steer', kind: 'return' as const, label: 'Send now', tooltip: 'Steer into the current reply.', disabled: blocked || isEditing,
                          run: () => { void run(current, () => onSteer(current)); } }]),
                      ]} />
                    </div>
                  </div>
                  {current.state === 'waiting' && <p className={styles.notice} role="status">Queued</p>}
                  {(current.state === 'steering' || current.state === 'sending') && <p className={styles.notice} role="status">Sending…</p>}
                  {current.state === 'processing' && <p className={styles.notice} role="status">Processing</p>}
                  {current.state === 'unconfirmed' && <p className={styles.notice} role="status">Delivery unconfirmed; message paused.</p>}
                  {failed !== null && <QueueWriteNotice outcome={failed} />}
                </div>
              </div></div></SizeMotion>
            </CollapsePresence>;
          })}
          {sending.map(message => <div key={message.id} className={styles.sending} data-nc-pending-send={message.id}>
            <div>
              {(message.text !== '' || !message.attachments?.length) && <OutgoingMessage speaker={message.author === 'you' ? 'you' : message.author === 'human' ? 'human' : 'unknown'} text={message.text} mobile={mobile} onOpenRef={onOpenRef} />}
              {message.attachments?.length ? <MessageImages attachments={message.attachments} /> : null}
            </div>
            <span className={styles.delivery} role="status">{message.delivery === 'queued' ? 'Queued' : message.delivery === 'failed' ? 'Not sent' : 'Sending…'}</span>
          </div>)}
          {pendingInputCount > 0 && <p className={styles.notice} role="status">
            {`${pendingInputCount} ${pendingInputCount === 1 ? 'input is' : 'inputs are'} waiting for execution.`}
          </p>}
          {overflow > 0 && <p className={styles.notice} role="status" data-nc-pending-overflow="">
            {`${overflow} ${entries.length > 0 ? 'more ' : ''}queued message` + `${overflow === 1 ? ' is' : 's are'} waiting but cannot be shown or edited here.`}
          </p>}
        </div>
    </section>}
  </SizeMotion>;
}

/** One refusal presentation shared by queue actions and the retained composer edit. */
export function QueueWriteNotice({ outcome }: Readonly<{ outcome: PlannerQueueWriteOutcome }>) {
  const status = noticeStatus(outcome);
  return noticeText(outcome) === null ? null : <div className={styles.notice} data-nc-pending-entry-notice="">
    <Banner status={status} role={status === 'info' ? 'status' : 'alert'} title={noticeHeading(outcome)} description={noticeText(outcome)} />
  </div>;
}
