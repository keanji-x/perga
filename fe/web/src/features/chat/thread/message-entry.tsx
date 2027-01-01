import mobileStyles from './mobile-composer.module.css';
import { memo } from 'react';
import type { ProseDensity } from '../../../ui/prose/public.tsx';
import { messageStatusLabel, type ConversationTurn } from '../../../../../core/domain/conversation.ts';
import type { PergaRef } from '../../../../../core/domain/perga-ref.ts';
import { InputCopy } from './input-copy.tsx';
import { MessageActions } from './message-actions.tsx';
import { MessageImages } from './message-images.tsx';
import { OutgoingMessage, type MemoryMentionRenderer } from './outgoing-message.tsx';
import { Reply, type ReplyImageFiles, type ReplyLinkRenderer } from './reply.tsx';
import styles from './thread.module.css';

/** Only the declared visual inputs of one ordinary message. Transcript grouping,
 * navigation and delivery policy remain in their owners; fields capture values
 * rather than assuming a caller preserves a message object's identity. */
type MessageEntryProps = Readonly<{
  id: string;
  mobile: boolean;
  atMs: number;
  /** Stable for this thread viewport/timezone; only a rendered row formats it. */
  timestampFormatter: Intl.DateTimeFormat | null;
  entryKey: string;
  author: ConversationTurn['author'];
  human: ConversationTurn['human'];
  imported: boolean;
  text: string;
  density?: ProseDensity;
  deliveryError?: string | undefined;
  messageStatus?: ConversationTurn['messageStatus'];
  supplemental?: boolean;
  attachments: ConversationTurn['attachments'];
  opens: boolean;
  gapLabel: string | null;
  queued: boolean;
  edited: boolean;
  replacement: boolean;
  imageFiles: ReplyImageFiles | null;
  renderLink?: ReplyLinkRenderer;
  renderMemoryMention?: MemoryMentionRenderer;
  onOpenRef?: (ref: PergaRef) => void;
  undoItemId?: number;
  onUndo?: (itemId: number, source: Pick<ConversationTurn, 'text' | 'attachments'>) => void;
  copyText: ((text: string) => Promise<void>) | undefined;
}>;

export const MessageEntry = memo(function MessageEntry({ id, entryKey, author, human, imported, text, density, deliveryError, messageStatus, supplemental, attachments,
  opens, gapLabel, queued, edited, replacement, imageFiles, renderLink, renderMemoryMention, onOpenRef, mobile, atMs, timestampFormatter, copyText, undoItemId, onUndo,
}: MessageEntryProps) {
  const senderId = human?.sessionId;
  const images = attachments?.length ? <MessageImages attachments={attachments} edited={edited} /> : null;
  const imageOnly = text === '' && images !== null;
  return (
    <div
      className={[opens ? styles.exchange : '', mobile && author !== 'agent' ? mobileStyles.userTurn : ''].filter(Boolean).join(' ')}
      data-nc-entry={entryKey}
      {...(opens ? { 'data-nc-exchange': id } : {})}
    >
      {/* A time only where the conversation restarted. */}
      {gapLabel !== null && (
        <p className={styles.gap}>{gapLabel}</p>
      )}
      {author !== 'agent' ? (
        <>
          {supplemental && <p className={`${styles.queuedNote} ${styles.steerLabel}`}>Steer</p>}
          <div className={styles.userBubbleRow}>
            {undoItemId !== undefined && onUndo !== undefined && <div className={styles.undoActions}>
              <MessageActions label="Message actions" actions={[{ id: 'undo', kind: 'undo', label: 'Undo & edit',
                tooltip: 'Undo & edit', run: () => onUndo(undoItemId, { text, attachments: attachments ?? [] }) }]} />
            </div>}
            {imageOnly ? images : <OutgoingMessage speaker={author} text={text} mobile={mobile} queued={queued}
              edited={edited} replacement={replacement} supplemental={supplemental}
              renderMemoryMention={renderMemoryMention} onOpenRef={onOpenRef} />}
          </div>
          {/* Attribution follows the bubble so a real source handoff preserves its position. */}
          {imported && <p className={styles.queuedNote}>Imported history · Unknown author</p>}
          {!imported && author === 'unknown' && <p className={styles.queuedNote}>Unknown author</p>}
          {!imported && author === 'human' && human?.displayName && <p className={styles.queuedNote}>
            {senderId !== undefined && onOpenRef !== undefined
              ? <button type="button" className={styles.authorLink} onClick={() => onOpenRef({ kind: 'session', sessionId: senderId })}>{human.displayName}</button>
              : human.displayName}
          </p>}
          {!imageOnly && images}
          {queued && (
            /* `role="status"`: it appears in response to the reader's own press, answering "did that go anywhere?". */
            <p className={styles.queuedNote} data-nc-queued-note="" role="status">
              Queued · sends when this turn ends
            </p>
          )}
          {/* The shared running indicator covers every message in the active turn. */}
          {deliveryError !== undefined ? (
            <div className={`${styles.queuedNote} ${styles.deliveryNote}`}>
              <span role="status">{deliveryError}</span>
              {copyText !== undefined && <InputCopy id={id} text={text} copyText={copyText} />}
            </div>
          ) : messageStatus !== undefined && messageStatus !== 'completed' && messageStatus !== 'processing' && (
            <p className={styles.queuedNote} role="status">{messageStatusLabel(messageStatus)}</p>
          )}
          {replacement && <p className={styles.queuedNote}>Replaces the marked message above</p>}
        </>
      ) : (
        <div data-nc-turn="agent">
          <>{imported && <p className={styles.queuedNote}>Imported history</p>}</>
          <Reply text={text} density={density} imageFiles={imageFiles} renderLink={renderLink} />
          {timestampFormatter !== null && <time className={mobileStyles.timestamp} dateTime={new Date(atMs).toISOString()}>{timestampFormatter.format(atMs)}</time>}
        </div>
      )}
    </div>
  );
});
