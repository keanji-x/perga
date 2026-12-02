import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_TOTAL_ATTACHMENT_BYTES } from '../api/perga-v1.js';
import { isUserConversationTurn, isPlannerTurnContext, type ConversationAttachment, type ConversationTurn, type TranscriptEntry } from './conversation.js';
import { TOO_MANY_IMAGES, TOO_MANY_IMAGE_BYTES } from './conversation-commands.js';
import { parseMessageWithRefs, pergaRefKey, type PergaRef } from './perga-ref.js';

const NO_COMPOSER_REFS: readonly PergaRef[] = Object.freeze([]);

/** What one conversation's composer holds: its words, quoted refs, and image previews. */
export type ComposerContent = Readonly<{
  text: string;
  attachments: readonly ConversationAttachment[];
  refs?: readonly PergaRef[];
  attachmentError?: string | null;
}>;

export const EMPTY_COMPOSER: ComposerContent = Object.freeze({
  text: '',
  attachments: Object.freeze([]),
  refs: Object.freeze([]),
});

export function isComposerEmpty(content: ComposerContent): boolean {
  return content.text.trim() === '' && content.attachments.length === 0 && (content.refs?.length ?? 0) === 0;
}

/** The same words, quoted refs, and images, in order. */
export function isSameComposer(left: ComposerContent, right: ComposerContent): boolean {
  const leftRefs = left.refs ?? NO_COMPOSER_REFS;
  const rightRefs = right.refs ?? NO_COMPOSER_REFS;
  return left.text === right.text
    && left.attachments.length === right.attachments.length
    && left.attachments.every((image, index) => image.id === right.attachments[index].id)
    && leftRefs.length === rightRefs.length
    && leftRefs.every((ref, index) => pergaRefKey(ref) === pergaRefKey(rightRefs[index]));
}

/**
 * The turn that ends at outcome `outcomeId`, as the transcript shows it: from its first user-role message after
 * the previous outcome through that outcome, where the server's replace starts deleting (the turn's first input row).
 * `null` when the transcript has no such outcome or the turn holds no user-role message.
 */
function editedTurnSpan(entries: readonly TranscriptEntry[], outcomeId: string): Readonly<{ start: number; end: number }> | null {
  const end = entries.findIndex((entry) => entry.author === 'turn' && entry.id === outcomeId);
  let start = -1;
  for (let index = end - 1; index >= 0 && entries[index].author !== 'turn'; index -= 1) {
    if (isUserConversationTurn(entries[index])) start = index;
  }
  if (start < 0) return null;
  // Replacement rebuilds the initial budget in the same input row. Preserve all other System events.
  while (start > 0 && isPlannerTurnContext(entries[start - 1])) start -= 1;
  return { start, end };
}

/**
 * What an Edit of that turn puts in the composer: its user-role messages a blank line apart, each image once in order.
 * Prompt and accepted steers, read as the transcript shows them.
 */
export function editedTurnRefill(entries: readonly TranscriptEntry[], outcomeId: string): ComposerContent | null {
  const span = editedTurnSpan(entries, outcomeId);
  if (span === null) return null;
  const said = entries.slice(span.start, span.end).filter((entry): entry is ConversationTurn => isUserConversationTurn(entry));
  const images = new Map<string, ConversationAttachment>();
  for (const image of said.flatMap((turn) => turn.attachments ?? [])) if (!images.has(image.id)) images.set(image.id, image);
  return { text: said.map((turn) => turn.text).filter((text) => text !== '').join('\n\n'), attachments: [...images.values()] };
}

/** User-role messages in that turn, which stay on screen and are marked while an Edit of the turn is open. */
export function editedTurnMessageIds(entries: readonly TranscriptEntry[], outcomeId: string): ReadonlySet<string> {
  const span = editedTurnSpan(entries, outcomeId);
  return new Set(span === null ? [] : entries.slice(span.start, span.end).filter((entry) => isUserConversationTurn(entry)).map((entry) => entry.id));
}

/** Whether that turn is still the conversation's latest: its outcome is the last thing the transcript shows. */
export function isLatestTurn(entries: readonly TranscriptEntry[], outcomeId: string): boolean {
  return entries.at(-1)?.id === outcomeId;
}

/** The transcript without a turn an Edit replaced; unchanged with none, or once it no longer shows that turn. */
export function withoutEditedTurn(entries: readonly TranscriptEntry[], outcomeId: string | null): readonly TranscriptEntry[] {
  const span = outcomeId === null ? null : editedTurnSpan(entries, outcomeId);
  return span === null ? entries : [...entries.slice(0, span.start), ...entries.slice(span.end + 1)];
}

/**
 * `refill` added to what a composer holds, never replacing it: words after a blank line, each image once, and no more
 * images than a message carries, the composer's one cap (#2068): a refill never makes a send the server must refuse.
 */
export function withRefill(content: ComposerContent, refill: ComposerContent): ComposerContent {
  const text = content.text.trim() === '' ? refill.text
    : refill.text === '' ? content.text : `${content.text}\n\n${refill.text}`;
  const held = new Set(content.attachments.map(image => image.id));
  const attachments = [...content.attachments];
  let total = attachments.reduce((bytes, image) => bytes + image.size, 0);
  let attachmentError = content.attachmentError;
  for (const image of refill.attachments) {
    if (held.has(image.id)) continue;
    if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) { attachmentError = TOO_MANY_IMAGES; break; }
    if (total + image.size > MAX_TOTAL_ATTACHMENT_BYTES) { attachmentError = TOO_MANY_IMAGE_BYTES; continue; }
    attachments.push(image);
    held.add(image.id);
    total += image.size;
  }
  const currentRefs = content.refs ?? NO_COMPOSER_REFS;
  const refillRefs = refill.refs ?? NO_COMPOSER_REFS;
  let mergedRefs: readonly PergaRef[] = currentRefs;
  if (refillRefs.length > 0) {
    const heldRefs = new Set(currentRefs.map(pergaRefKey));
    const nextRefs = [...currentRefs];
    for (const ref of refillRefs) {
      const key = pergaRefKey(ref);
      if (heldRefs.has(key)) continue;
      heldRefs.add(key);
      nextRefs.push(ref);
    }
    if (nextRefs.length !== currentRefs.length) mergedRefs = nextRefs;
  }
  return {
    text,
    attachments: attachments.length === content.attachments.length ? content.attachments : attachments,
    ...(mergedRefs.length > 0 ? { refs: mergedRefs } : {}),
    ...(attachmentError === undefined ? {} : { attachmentError }),
  };
}

/** Rehydrates a serialized outgoing message back into editable composer text, refs, and attachments. */
export function composerContentFromSentMessage(
  text: string,
  attachments: readonly ConversationAttachment[] = [],
): ComposerContent {
  const parsed = parseMessageWithRefs(text);
  return {
    text: parsed.body,
    attachments,
    ...(parsed.refs.length > 0 ? { refs: parsed.refs } : {}),
  };
}
