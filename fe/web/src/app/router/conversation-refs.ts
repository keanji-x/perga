import { useCallback, useMemo } from 'react';
import type { Conversation } from '../../../../core/domain/conversation.ts';
import {
  describePergaRef,
  pergaRefKey,
  serializeMessageWithRefs,
  type PergaRef,
} from '../../../../core/domain/perga-ref.ts';
import type { ReportFileLinkTarget } from '../../../../core/domain/report-file.ts';
import type { ReportSourceLinkTarget } from '../../../../core/domain/report-source.ts';
import type { ReportLinkTarget, SessionLinkTarget } from '../../../../core/domain/report.ts';
import { revealReportAnchor } from '../../features/report/anchor/public.ts';
import { useCommittedCallback } from '../../ui/state/committed-callback.ts';
import type { ConversationDraft, ConversationRegistry } from '../conversations/public.tsx';

const NO_DRAFT_REFS: readonly PergaRef[] = Object.freeze([]);

function appendUniqueRef(currentRefs: readonly PergaRef[] | undefined, ref: PergaRef): readonly PergaRef[] {
  const existing = currentRefs ?? NO_DRAFT_REFS;
  const refKey = pergaRefKey(ref);
  return existing.some((item) => pergaRefKey(item) === refKey) ? existing : [...existing, ref];
}

/** Composes ConversationRegistry-backed quoted refs and typed reference navigation for one conversation pane. */
export function useConversationComposerRefs({
  sourceScopeId,
  fileScopeId,
  imageTrackId,
  rows,
  open,
  existingId,
  draftOpen,
  draft,
  draftLocked,
  heldRefs,
  registry,
  openChatLink,
  openSessionLink,
  openChatFile,
  openChatSource,
  openConversation,
  startDraft,
  onPresent,
  requestComposerFocus,
  bumpComposerFocus,
}: Readonly<{
  sourceScopeId: string;
  fileScopeId: string;
  imageTrackId: string | null;
  rows: readonly Conversation[];
  open: Conversation | null;
  existingId: string | null;
  draftOpen: boolean;
  draft: ConversationDraft | null;
  draftLocked: boolean;
  heldRefs: readonly PergaRef[];
  registry: Pick<ConversationRegistry, 'composerOf' | 'editComposer' | 'editDraft' | 'draftOf'>;
  openChatLink: (target: ReportLinkTarget) => void;
  openSessionLink: (target: SessionLinkTarget) => void;
  openChatFile: (owner: string, target: ReportFileLinkTarget) => void;
  openChatSource: (owner: string, target: ReportSourceLinkTarget) => void;
  openConversation: (conversation: Conversation) => void;
  startDraft: () => void;
  onPresent?: () => void;
  requestComposerFocus: (conversationId: string) => void;
  bumpComposerFocus: () => void;
}>) {
  const { editComposer } = registry;

  const openMessageRef = useCallback((ref: PergaRef) => {
    if (ref.kind === 'session') {
      openSessionLink({ sessionId: ref.sessionId });
      return;
    }
    const ownerTrackId = imageTrackId ?? fileScopeId;
    if (ref.kind === 'report') {
      const targetTrackId = ref.trackId ?? ownerTrackId;
      openChatLink({ trackId: targetTrackId, blockId: ref.blockId ?? null });
      if (ref.blockId !== undefined && ref.blockId !== '' && targetTrackId === fileScopeId) {
        revealReportAnchor(ref.blockId);
      }
      return;
    }
    if (ref.kind === 'file') {
      openChatFile(ownerTrackId, { path: ref.path, line: ref.line, endLine: ref.endLine });
      return;
    }
    if (ref.kind === 'source' && ref.sourceId !== null) {
      openChatSource(ownerTrackId, {
        destination: ref.destination,
        sourceId: ref.sourceId,
        quoteId: ref.quoteId ?? null,
      });
    }
  }, [fileScopeId, imageTrackId, openChatFile, openChatLink, openChatSource, openSessionLink]);

  const activeDraftRefs = draftOpen
    ? (draft?.refs ?? NO_DRAFT_REFS)
    : existingId !== null
      ? heldRefs
      : NO_DRAFT_REFS;

  const activeDraftRefItems = useMemo(() => activeDraftRefs.map(describePergaRef), [activeDraftRefs]);

  const removeDraftRef = useCallback((id: string) => {
    if (draftOpen && draft !== null) {
      if (draftLocked) return;
      registry.editDraft(draft, (current) => {
        const currentRefs = current.refs ?? NO_DRAFT_REFS;
        const next = currentRefs.filter((item) => pergaRefKey(item) !== id);
        return next.length === currentRefs.length ? current : { ...current, refs: next.length > 0 ? next : undefined };
      });
      return;
    }
    if (existingId === null) return;
    editComposer(existingId, (current) => {
      const currentRefs = current.refs ?? NO_DRAFT_REFS;
      const next = currentRefs.filter((item) => pergaRefKey(item) !== id);
      return next.length === currentRefs.length ? current : { ...current, refs: next };
    });
  }, [draftOpen, draft, draftLocked, registry, existingId, editComposer]);

  const openDraftRefById = useCallback((id: string) => {
    const found = activeDraftRefs.find((item) => pergaRefKey(item) === id);
    if (found !== undefined) openMessageRef(found);
  }, [activeDraftRefs, openMessageRef]);

  const addDraftRef = useCommittedCallback(sourceScopeId, (ref: PergaRef) => {
    const appendToExisting = (conversationId: string) => {
      editComposer(conversationId, (current) => {
        const nextRefs = appendUniqueRef(current.refs, ref);
        return nextRefs === current.refs ? current : { ...current, refs: nextRefs };
      });
    };
    const appendToDraft = (targetDraft: ConversationDraft) => {
      if (targetDraft.creating || targetDraft.submitted !== null) return;
      registry.editDraft(targetDraft, (current) => {
        if (current.creating || current.submitted !== null) return current;
        const nextRefs = appendUniqueRef(current.refs, ref);
        return nextRefs === current.refs ? current : { ...current, refs: nextRefs };
      });
    };

    if (open !== null) {
      onPresent?.();
      requestComposerFocus(open.id);
      appendToExisting(open.id);
      return;
    }
    if (draftOpen && draft !== null) {
      onPresent?.();
      bumpComposerFocus();
      appendToDraft(draft);
      return;
    }
    const preferred = rows.find((row) => row.isLead && row.archivedAt == null)
      ?? rows.find((row) => row.archivedAt == null)
      ?? rows[0];
    if (preferred !== undefined) {
      openConversation(preferred);
      appendToExisting(preferred.id);
      return;
    }
    startDraft();
    const created = registry.draftOf(sourceScopeId);
    if (created !== null) appendToDraft(created);
  });

  const formatForExistingSend = useCallback((conversationId: string, text: string) => {
    const refs = registry.composerOf(conversationId).refs ?? NO_DRAFT_REFS;
    return {
      hasRefs: refs.length > 0,
      payload: refs.length > 0 ? serializeMessageWithRefs(refs, text) : text,
    };
  }, [registry]);

  const clearExistingRefs = useCallback((conversationId: string) => {
    editComposer(conversationId, (current) => ({ ...current, refs: NO_DRAFT_REFS }));
  }, [editComposer]);

  const formatForDraftSend = useCallback((targetDraft: ConversationDraft, text: string) => {
    const refs = targetDraft.refs ?? NO_DRAFT_REFS;
    return refs.length > 0 ? serializeMessageWithRefs(refs, text) : text;
  }, []);

  return {
    activeDraftRefs,
    activeDraftRefItems,
    addDraftRef,
    removeDraftRef,
    openDraftRefById,
    openMessageRef,
    formatForExistingSend,
    clearExistingRefs,
    formatForDraftSend,
  };
}
