import { Badge } from '../../../ui/badge/public.tsx';
import { RefChip } from '../../../ui/ref-chip/public.tsx';
import type { ReactNode } from 'react';
import type { MemoryMention } from '../../../../../core/domain/memory.ts';
import { sentMentionParts } from '../../../../../core/domain/mentions.ts';
import { describePergaRef, parseMessageWithRefs, type PergaRef } from '../../../../../core/domain/perga-ref.ts';
import mobileStyles from './mobile-composer.module.css';
import styles from './thread.module.css';

/** The same readable outgoing text before and after a conversation exists.
 * Callers own delivery, grouping, attachments and identity; no row or clock is needed. */
export type MemoryMentionRenderer = (scope: MemoryMention['scope'], pill: ReactNode) => ReactNode;

function renderMentionedText(text: string, renderMemoryMention?: MemoryMentionRenderer) {
  return sentMentionParts(text).map((part, index) => {
    if (part.label === null) return part.text;
    const pill = <Badge>{part.label}</Badge>;
    return <span key={index} className={styles.mentionToken} data-nc-sent-mention="" title={part.text}>
      {part.memoryScope === undefined ? pill : renderMemoryMention?.(part.memoryScope, pill) ?? pill}
    </span>;
  });
}

export function OutgoingMessage({ text, mobile, speaker, queued = false, edited = false, replacement = false, renderMemoryMention, onOpenRef }: Readonly<{
  text: string;
  speaker: 'you' | 'human' | 'unknown';
  mobile: boolean;
  queued?: boolean;
  edited?: boolean;
  replacement?: boolean;
  renderMemoryMention?: MemoryMentionRenderer;
  onOpenRef?: (ref: PergaRef) => void;
}>) {
  const parsed = parseMessageWithRefs(text);
  const stateAttrs = {
    'data-nc-turn': speaker,
    ...(queued ? { 'data-nc-queued': '' } : {}),
    ...(edited ? { 'data-nc-editing': '' } : {}),
    ...(replacement ? { 'data-nc-replacement': '' } : {}),
  };

  if (parsed.refs.length === 0) {
    return (
      <p className={`${styles.said} ${mobile ? mobileStyles.said : ''}`} {...stateAttrs}>
        {renderMentionedText(text, renderMemoryMention)}
      </p>
    );
  }

  return (
    <div className={`${styles.said} ${styles.saidWithRefs} ${mobile ? mobileStyles.said : ''}`} {...stateAttrs}>
      <div className={styles.messageRefs} data-nc-message-refs="">
        {parsed.refs.map((ref, index) => {
          const summary = describePergaRef(ref);
          const actionable = onOpenRef !== undefined
            && (ref.kind === 'report' || ref.kind === 'session' || ref.kind === 'file' || (ref.kind === 'source' && ref.sourceId !== null));
          return (
            <RefChip
              key={`${summary.id}:${index}`}
              item={summary}
              surface="message"
              onOpen={actionable ? () => onOpenRef(ref) : undefined}
            />
          );
        })}
      </div>
      {parsed.body !== '' && (
        <p className={styles.saidBody}>{renderMentionedText(parsed.body, renderMemoryMention)}</p>
      )}
    </div>
  );
}
