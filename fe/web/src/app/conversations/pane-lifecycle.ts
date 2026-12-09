import { useEffect, useLayoutEffect, useRef } from 'react';
import type { Conversation } from '../../../../core/domain/conversation.ts';
import { useConversationCommands, useConversationDraftSlot, useConversationOpenRequest, type ConversationDraft, type ConversationRegistry } from './public.tsx';
import { useConversationViewTarget } from '../providers/ui-preferences.tsx';

type SetOpenTarget = ReturnType<typeof useConversationViewTarget>[1];

export function useConversationDraftRetention({ discardUnsentDraft, sourceScopeId }: Readonly<{
  discardUnsentDraft: ConversationRegistry['discardUnsentDraft'];
  sourceScopeId: string;
}>) {
  /* Preserve only a draft whose request actually left the browser; an untouched or
       locally refused draft has no server identity. */
  useEffect(() => {
    return () => { discardUnsentDraft(sourceScopeId); };
  }, [discardUnsentDraft, sourceScopeId]);
}

/** Resolve selection before a panel derives parent/child ownership or presentation gates. */
export function useConversationPaneTarget(sourceScopeId: string, rows: readonly Conversation[], initialRowId: string | null = null) {
  const registry = useConversationCommands();
  const [target, setOpenTarget] = useConversationViewTarget(sourceScopeId, initialRowId);
  const slot = useConversationDraftSlot(sourceScopeId);
  const adoptedDraftId = slot?.kind === 'adopted' ? slot.conversationId : null;
  const adoptedRow = adoptedDraftId === null ? undefined : rows.find(row => row.id === adoptedDraftId);
  /* Adoption: the reducer moves a matching `{ scopeId, key }` from `held` to
       `adopted`; if the create settles while unmounted, the outcome waits here. */
  useEffect(() => {
    if (adoptedRow === undefined) return;
    if (target?.kind === 'draft') setOpenTarget({ kind: 'row', id: adoptedRow.id });
    registry.finishDraftAdoption(sourceScopeId, adoptedRow.id);
  }, [adoptedRow, registry, sourceScopeId, setOpenTarget, target]);
  // The row must already be real. A close or another selection never projects it.
  return [target?.kind === 'draft' && adoptedRow !== undefined
    ? { kind: 'row' as const, id: adoptedRow.id } : target, setOpenTarget] as const;
}

export function useRequestedConversationOpen({ registry, rows, setOpenTarget, requestComposerFocus, inline }: Readonly<{
  registry: Pick<ConversationRegistry, 'clearOpenRequest'>;
  rows: readonly Conversation[];
  setOpenTarget: SetOpenTarget;
  requestComposerFocus: (id: string) => void;
  inline: boolean | undefined;
}>) {
  const request = useConversationOpenRequest();
  /* Consumed only when the rows are loaded AND contain the id, never cleared on
       absence: the list arrives a round trip after the request, and the id may
       belong to another track. */
  useLayoutEffect(() => {
    const requestedOpenId = request?.id ?? null;
    if (requestedOpenId === null || inline === true) return;
    /* Captured here, not read at render time: the request is cleared in the same
           commit that opens the row. */
    const focusComposer = request?.focusComposer === true;
    if (!rows.some((row) => row.id === requestedOpenId)) return;
    setOpenTarget({ kind: 'row', id: requestedOpenId });
    if (focusComposer) requestComposerFocus(requestedOpenId);
    registry.clearOpenRequest();
  }, [registry, request, rows, setOpenTarget, requestComposerFocus, inline]);
}

export function useConversationDraftAutoSend({ draftOpen, draft, creating, registry, sendDraft }: Readonly<{
  draftOpen: boolean;
  draft: ConversationDraft | null;
  creating: boolean;
  registry: Pick<ConversationRegistry, 'editDraft'>;
  sendDraft: (text: string) => void;
}>) {
  const autoSent = useRef<string | null>(null);
  const sendDraftRef = useRef(sendDraft);
  sendDraftRef.current = sendDraft;
  useEffect(() => {
    if (!draftOpen || draft?.autoSend !== true || draft.text === null || draft.submitted !== null
      || creating || autoSent.current === draft.key) return;
    autoSent.current = draft.key;
    // Consume the one-shot intent before delivery; retry keys must never re-arm it.
    registry.editDraft(draft, (current) => ({ ...current, autoSend: false }));
    sendDraftRef.current(draft.text);
  }, [draftOpen, draft, creating, registry]);
}
