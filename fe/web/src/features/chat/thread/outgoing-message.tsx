import { Icon } from '../../../ui/icon/public.tsx';
import { Badge } from '../../../ui/badge/public.tsx';
import { Button } from '../../../ui/button/public.tsx';
import { useState } from '../../../ui/state/public.ts';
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

function renderMentionedText(text: string, renderMemoryMention?: MemoryMentionRenderer, onOpenRef?: (ref: PergaRef) => void) {
  return sentMentionParts(text).map((part, index) => {
    if (part.label === null) return part.text;
    const pill = <Badge>{part.label}</Badge>;
    if (part.trackId && onOpenRef) {
      const trackId = part.trackId;
      return <button key={index} type="button" className={styles.mentionToken} data-nc-sent-mention=""
        title={trackId} aria-label={`Open track ${part.label}`}
        onClick={() => onOpenRef({ kind: 'report', trackId })}>
        <Icon name="link" size="xs" /><span>{part.label}</span>
      </button>;
    }
    return <span key={index} className={styles.mentionToken} data-nc-sent-mention="" title={part.text}>
      {part.memoryScope === undefined ? pill : renderMemoryMention?.(part.memoryScope, pill) ?? pill}
    </span>;
  });
}

// A long paste often ends with the actual instruction. Keep both ends in view.
function steerPreview(body: string): string | null {
  const trimmed = body.trim();
  const lines = trimmed.split(/\r?\n/);
  if (trimmed.length <= 480 && lines.length <= 8) return null;
  const head = Array.from(lines.slice(0, 2).join('\n')).slice(0, 100).join('');
  const tail = Array.from(lines.slice(-2).join('\n')).slice(-140).join('');
  return `${head.trimEnd()}\n…\n${tail.trimStart()}`;
}

export function OutgoingMessage({ text, mobile, speaker, queued = false, edited = false, replacement = false, supplemental, renderMemoryMention, onOpenRef }: Readonly<{
  text: string;
  speaker: 'you' | 'human' | 'unknown';
  mobile: boolean;
  queued?: boolean;
  edited?: boolean;
  replacement?: boolean;
  supplemental?: boolean;
  renderMemoryMention?: MemoryMentionRenderer;
  onOpenRef?: (ref: PergaRef) => void;
}>) {
  const parsed = parseMessageWithRefs(text);
  const [expanded, setExpanded] = useState(false);
  const preview = supplemental ? steerPreview(parsed.body) : null;
  const stateAttrs = {
    'data-nc-turn': speaker,
    ...(queued ? { 'data-nc-queued': '' } : {}),
    ...(edited ? { 'data-nc-editing': '' } : {}),
    ...(replacement ? { 'data-nc-replacement': '' } : {}),
  };

  if (parsed.refs.length === 0 && preview === null) {
    return (
      <p className={`${styles.said} ${mobile ? mobileStyles.said : ''}`} {...stateAttrs}>
        {renderMentionedText(text, renderMemoryMention, onOpenRef)}
      </p>
    );
  }

  return (
    <div className={`${styles.said} ${styles.saidWithRefs} ${mobile ? mobileStyles.said : ''}`} {...stateAttrs}>
      {parsed.refs.length > 0 && <div className={styles.messageRefs} data-nc-message-refs="">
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
      </div>}
      {parsed.body !== '' && (
        <p className={styles.saidBody}>{renderMentionedText(preview !== null && !expanded ? preview : parsed.body, renderMemoryMention, onOpenRef)}</p>
      )}
      {preview !== null && <Button variant="ghost" size="sm" className={styles.steerToggle}
        label={expanded ? 'Show less' : 'Show full message'} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)} />}
    </div>
  );
}
