import { CrossSessionAttention } from '../../features/chat/thread/activity-switcher.tsx';
import { activityOrder, cardActivityState, type ActivityState } from '../../../../core/domain/activity.ts';
import { HStack } from '../../ui/layout/public.tsx';
import { permissionModesForProvider } from '../../../../core/domain/agent-providers.ts';
import { providerPresentation } from '../../../../core/domain/provider-presentation.ts';
import { conversationCommandEnabled } from '../../../../core/domain/conversation-action.ts';
import { permissionModeAfterProviderChange,resolvePermissionControl } from '../../../../core/domain/planner-permission-mode.ts';
import { composerCommands,conversationCommandBindings,conversationCommands } from '../../features/chat/thread/composer-command.ts';
import { PendingQueue } from '../../features/chat/thread/pending-queue.tsx';
import { useThreadReadingView } from '../../features/chat/thread/reading-view.tsx';
import { ConversationSessionHeader } from '../../features/chat/thread/session-header.tsx';
import { useContentAdmission } from '../../ui/content-presentation/public.ts';
import { LoadingStatus } from '../../ui/loading-status/public.tsx';
import type { PaneResizeGroup } from '../../ui/drawer/resize-group.ts';
import { writeClipboardText } from '../../ui/operation-feedback/clipboard.ts';
import { ConversationApprovalControl } from '../conversations/approval-control.tsx';
import type { ConversationRouteIntent,PlannerConversationScope } from '../conversations/contracts.ts';
import { createConversationDraftActions } from '../conversations/draft-actions.ts';
import { useConversationDraftAutoSend,useConversationDraftRetention,useConversationEscape,useConversationPaneTarget,useRequestedConversationOpen } from '../conversations/pane-lifecycle.ts';
import { useConversationStore } from '../conversations/store.ts';
import { managedProvidersQueryOptions,useManagedProviders } from '../providers/managed-providers.ts';
import { useConversationActionArea } from './conversation-action-area.tsx';
import { useConversationLinks } from './conversation-links.tsx';
import { useMemorySaveControl } from './memory-save-control.tsx';
import { usePlannerSwitchControl } from './planner-switch-control.ts';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { createRef,useCallback,useEffect,useLayoutEffect,useMemo,useRef,type Dispatch,type SetStateAction } from 'react';

import type { AgentProvider, AskAnswer } from '../../../../core/domain/presentation-types.ts';
import { normalizeWireAgentProvider } from '../../../../core/api/schemas.ts';
import { canSwitchSessionProvider } from '../../../../core/domain/conversation-models.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { approvalsForSession,type PendingApproval } from '../../../../core/domain/approval.ts';
import { type OpenAsk } from '../../../../core/domain/ask.ts';
import {
conversationDisplayTitle,
conversationName,
isUserConversationTurn,
type Conversation,
type ConversationTurn,
type ModelSelection,
type PendingQueueEntry,
type TranscriptEntry
} from '../../../../core/domain/conversation.ts';
import {
type ReportFileLinkTarget
} from '../../../../core/domain/report-file.ts';
import {
type ReportLinkTarget
} from '../../../../core/domain/report.ts';
import {
  describePergaRef,
  pergaRefKey,
  serializeMessageWithRefs,
  type PergaRef,
} from '../../../../core/domain/perga-ref.ts';
import { revealReportAnchor } from '../../features/report/anchor/public.ts';
import {
toTrack
} from '../../../../core/domain/track.ts';
import { ConversationSwitcherSheet } from '../../features/chat/dock/conversation-switcher-sheet.tsx';
import { ChatList } from '../../features/chat/list/public.tsx';
import { RenameConversationDialog } from '../../features/chat/rename-dialog.tsx';
import { ContextRing } from '../../features/chat/thread/context-ring.tsx';
import { useMentionTrigger } from '../../features/chat/thread/mention-trigger.tsx';
import { ModelPill,PermissionModePill } from '../../features/chat/thread/model-pill.tsx';
import {
  MobileConversationMetaBar,
  mobileConversationRoleSlot,
  mobileConversationSubtitle,
} from './mobile-conversation-controls.tsx';
import type { ModelGroup } from '../../features/chat/thread/model-selection.ts';
import { MessageImages } from '../../features/chat/thread/message-images.tsx';
import { OutgoingMessage, type MemoryMentionRenderer } from '../../features/chat/thread/outgoing-message.tsx';
import {
ChatFooterError,ChatFooterNotice,ChatFooterRemedy,ChatThread,
type ComposerFocusHandle,
} from '../../features/chat/thread/public.tsx';
import {
PlannerAttachButton,usePlannerAttachments,
type AttachmentDraft,
} from '../../features/planner/attachments.tsx';
import { ComposerAttachmentStrip } from '../../ui/composer-attachments/public.tsx';
import { ComposerRefStrip } from '../../ui/ref-chip/public.tsx';
import { useCommittedCallback } from '../../ui/state/committed-callback.ts';
import { useState } from '../../ui/state/public.ts';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import {
useConversationAttachments,
useConversationCommands,
useConversationDraft,
useConversationAttachmentError,
useConversationRefs,
type ConversationDraftId
} from '../conversations/public.tsx';
import { createTrackWorkspaceFilesPort } from '../providers/directory.ts';
import { useMentionSearch } from '../providers/mentions.ts';
import { useTrackFileMentionSearch } from '../providers/file-mention-search.ts';
import { useReadReceipt,useReadReceipts,useViewReadReceipt } from '../providers/read-receipts.tsx';
import { trackDetailQueryOptions } from '../providers/track-queries.ts';
import { useConversationDrawerResize } from '../shell/public.tsx';
import footerStyles from './composer-footer.module.css';
import { ConversationComposer,ConversationDock } from './conversation-composer.tsx';
import { ConversationSurface,type EmbeddedConversationPresentation } from './mobile-conversation-surface.tsx';
import {
pathFor,useGo,
useTrackFileNavigation
} from './navigation.ts';

import type { ConversationPanelOptions,ConversationPanelSource } from './conversation-panel-contract.ts';
const NO_ASKS: readonly OpenAsk[] = Object.freeze([]);
const NO_DRAFT_REFS: readonly PergaRef[] = Object.freeze([]);
export function useConversationPane(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  source: ConversationPanelSource,
  target: ReturnType<typeof useConversationPaneTarget>,
  options?: { onPresent?: () => void; onAdmittedMessage?: (id: string) => void; embedded?: EmbeddedConversationPresentation; onArchive?: (cardId: string, archived: boolean) => Promise<void>; onRename?: ConversationPanelOptions['onRename']; onTerminal?: () => void; retainCompanion?: boolean; companionVisible?: boolean; reportComposer?: Readonly<{ ready: boolean; returnLabel: string; conversationId: string | null }>; showSideCommand?: boolean; stacked?: boolean; ownedCardIds?: readonly string[]; showTrack?: boolean; resizable?: boolean; inline?: boolean; slotId?: string; enabled?: boolean; presented?: boolean;
    onRevealActivitySource?: ConversationPanelOptions['onRevealActivitySource'];
    workspace?: ConversationPanelOptions['workspace']; mobileSheet?: boolean; allowNewConversation?: boolean; title?: string; initialFocusRowId?: string | null;
    companion?: (group: PaneResizeGroup) => React.ReactNode; onSide?: (source: Conversation, entries: readonly TranscriptEntry[], question: string) => void | boolean },
) {
  /* Existing conversation selection survives navigation; unfinished drafts
     retain their separate ConversationProvider lifecycle. */
  const [openTarget, setOpenTarget] = target;
  const registry = useConversationCommands();
  const sourceScopeId = options?.slotId ?? source.scopeId;
  const onRename = options?.onRename;
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null);
  if (onRename === undefined && renameTarget !== null) setRenameTarget(null);
  const requestRename = onRename === undefined ? undefined : setRenameTarget;
  // Terminal intent belongs to this pane's scope, including its draft. Keep the
  // event identity stable while dispatching to the latest committed Track view.
  const revealTerminal = useCommittedCallback(sourceScopeId, () => { options?.onTerminal?.(); });
  const onTerminal = options?.onTerminal === undefined ? undefined : revealTerminal;
  /* The conversation whose composer this route was asked to put the caret in. Held
       here because the request is cleared in the same commit that opens the row;
       dropped when the drawer closes. */
  const initialFocusRowId = options?.initialFocusRowId ?? null;
  const [previousInitialFocusRowId, setPreviousInitialFocusRowId] = useState(initialFocusRowId);
  const [composerFocusFor, setComposerFocusFor] = useState(initialFocusRowId);
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const requestComposerFocus = useCallback((id: string) => {
    setComposerFocusFor(id);
    setComposerFocusRequest(count => count + 1);
  }, [setComposerFocusFor, setComposerFocusRequest]);
  if (previousInitialFocusRowId !== initialFocusRowId) {
    setPreviousInitialFocusRowId(initialFocusRowId);
    if (previousInitialFocusRowId === null && initialFocusRowId !== null) requestComposerFocus(initialFocusRowId);
  }
  const openRowId = options?.enabled === false ? null : openTarget?.kind === 'row' ? openTarget.id : null;
  // A retained controller may keep reading resources while its pane is hidden.
  // App composition owns presentation; visible-only effects consume it here.
  const panePresented = options?.presented !== false;
  const compactViewport = useCompactViewport();
  const compactComposer = options?.reportComposer !== undefined && compactViewport && options?.enabled !== false && options?.inline !== true;
  const mobileSheet = compactComposer || (compactViewport && options?.mobileSheet === true);
  const allowNewConversation = options?.inline !== true && options?.allowNewConversation !== false;
  const receipts = useReadReceipts();
  // Keep the selected conversation and its draft together when its sheet closes.
  // Status priority chooses a destination only when there is no retained owner.
  const dockRowId = compactComposer ? options?.reportComposer?.conversationId ?? null : null;
  const composerRowId = openRowId ?? dockRowId;
  // The app owns provider metadata reads (permission modes and capabilities).
  const managedProvidersQuery = useQuery({
    ...managedProvidersQueryOptions(transport, unauthorized, source.executionTargetId),
    enabled: composerRowId !== null,
  });
  // Reset closed-pane focus before a queued open requests composer focus in the same commit.
  useLayoutEffect(() => { if (openRowId === null) setComposerFocusFor(null); }, [openRowId]);
  const scope: PlannerConversationScope | null = composerRowId !== null
    ? source.scopeOf(composerRowId)
    : null;
  // Shared cache with the Track route, also available for Today and side conversations.
  const imageTrackId = scope?.id ?? null;
  const imageTrack = useQuery({
    ...trackDetailQueryOptions(transport, imageTrackId ?? '', unauthorized),
    enabled: imageTrackId !== null && source.workspaceRoot === null,
  });
  const imageRoot = source.workspaceRoot
    ?? (imageTrack.data === undefined ? null : toTrack(imageTrack.data.track).agentCwd);
  const queryClient = useQueryClient();
  const conversationFiles = useMemo(() => imageTrackId === null ? null
    : createTrackWorkspaceFilesPort(transport, unauthorized, imageTrackId, queryClient), [imageTrackId, transport, unauthorized, queryClient]);
  const imageFiles = useMemo(() => imageRoot === null || conversationFiles === null ? null : ({
    root: imageRoot, files: conversationFiles,
  }), [imageRoot, conversationFiles]);
  const routeIntent: ConversationRouteIntent = {
    rows: source.rows, rememberOn: source.rememberOn, ownedCardIds: options?.ownedCardIds, visible: panePresented && openRowId !== null,
  };


  const rows = source.rows;
  const store = useConversationStore(transport, unauthorized, scope, routeIntent);
  /* The Planner's row offers Area reports and answers its durable questions. */
  const plannerRow = source.planner !== null && openRowId === source.planner.cardId ? source.planner : null;
  const memoryAreaId = source.planner?.memoryAreaId === undefined
    ? source.planner?.areaId ?? null : source.planner.memoryAreaId;
  const fileSearch = useTrackFileMentionSearch(transport, unauthorized, scope?.id ?? source.scopeId);
  const mentionTrigger = useMentionTrigger(useMentionSearch(transport, unauthorized,
    plannerRow?.areaId ?? null, source.scopeId, undefined, memoryAreaId, fileSearch), memoryAreaId !== false, fileSearch);
  const renderMemoryMention = useCallback<MemoryMentionRenderer>((scope, pill) => {
    if (memoryAreaId === false) return pill;
    if (scope === 'global') return <Link to={pathFor({ name: 'memory' })}>{pill}</Link>;
    return memoryAreaId === null ? pill : <Link to={pathFor({ name: 'area-memory', areaId: memoryAreaId })}>{pill}</Link>;
  }, [memoryAreaId]);
  /* The open conversation's own composer: words and images live in the registry per conversation,
       so closing keeps them and switching shows the other conversation's own. */
  const composerId = scope?.cardId ?? null;
  const heldAttachments = useConversationAttachments(composerId);
  const heldRefs = useConversationRefs(composerId);
  const attachmentError = useConversationAttachmentError(composerId);
  const scopeTrackId = scope?.id;
  useEffect(() => {
    registry.bindDraftScope(sourceScopeId, source.scopeId);
    if (composerId !== null && scopeTrackId !== undefined) registry.bindConversation(composerId, scopeTrackId);
  }, [registry, sourceScopeId, source.scopeId, composerId, scopeTrackId]);
  const { editComposer } = registry;
  const setComposerText = useCallback<Dispatch<SetStateAction<string>>>((action) => {
    if (composerId === null) return;
    editComposer(composerId, (current) => {
      const text = typeof action === 'function' ? action(current.text) : action;
      return text === current.text ? current : { ...current, text };
    });
  }, [composerId, editComposer]);
  const changeAttachments = useCallback((change: (current: AttachmentDraft) => Required<AttachmentDraft>) => {
    if (composerId === null) return;
    editComposer(composerId, current => ({ ...current, ...change(current) }));
  }, [composerId, editComposer]);
  const attachments = usePlannerAttachments({ attachments: heldAttachments, attachmentError }, changeAttachments);
  const shownComposer = useRef(composerId);
  shownComposer.current = composerId;
  const focusComposer = useCommittedCallback(sourceScopeId, (conversationId: string) => {
    if (panePresented && shownComposer.current === conversationId) setComposerFocusRequest((count) => count + 1);
  });
  /* The one readiness every response action and the continue guidance share. */
  const archived = rows.find(row => row.id === composerRowId)?.archivedAt != null;
  const coldReadonly = !store.runReady && (archived || source.trackClosed);
  const canContinue = !archived && store.runReady && store.runError === null && store.historyReady && !store.sendBlocked && !store.working && !store.stopping;
  /* An existing conversation keeps its provider once it has history; before the first input it can switch freely. */
  const scopeProvider: AgentProvider = scope === null ? 'codex' : scope.provider;
  const activeProvider: AgentProvider = (store.session?.id === composerRowId && store.session.provider
    ? normalizeWireAgentProvider(store.session.provider)
    : null) ?? scopeProvider;
  const go = useGo();
  const { openFile: openChatWorkspaceFile } = useTrackFileNavigation();
  const openChatLink = useCallback((target: ReportLinkTarget) => {
    go({ name: 'track', trackId: target.trackId, blockId: target.blockId ?? undefined });
  }, [go]);
  const { scopeId: fileScopeId, openFile: openTrackFile } = source;
  const openChatFile = useCallback((owner: string, target: ReportFileLinkTarget) => {
    if (owner === fileScopeId && openTrackFile !== undefined) openTrackFile(target);
    else openChatWorkspaceFile(owner, target.path, target);
  }, [openChatWorkspaceFile, fileScopeId, openTrackFile]);
  const openMessageRef = useCallback((ref: PergaRef) => {
    if (ref.kind === 'report') {
      const targetTrackId = ref.trackId ?? imageTrackId ?? fileScopeId;
      openChatLink({ trackId: targetTrackId, blockId: ref.blockId ?? null });
      if (ref.blockId !== undefined && ref.blockId !== '' && targetTrackId === fileScopeId) {
        revealReportAnchor(ref.blockId);
      }
      return;
    }
    if (ref.kind === 'file') {
      openChatFile(imageTrackId ?? fileScopeId, { path: ref.path, line: ref.line, endLine: ref.endLine });
    }
  }, [fileScopeId, imageTrackId, openChatFile, openChatLink]);
  const chatLinks = useConversationLinks({ transport, unauthorized, conversationId: openRowId, trackId: imageTrackId,
    root: imageRoot, files: conversationFiles, onOpenLink: openChatLink, onOpenFile: openChatFile });
  const open = store.conversations.find((conversation) => conversation.id === openRowId) ?? null;
  const directChildren = compactViewport || open === null ? []
    : store.conversations.filter(conversation => conversation.parentSessionId === open.id);
  const hasPendingMessages = store.pendingQueue.length > 0 || store.pendingSends.length > 0;
  const openTurns = open === null ? [] : store.turns;
  const canSwitchProvider = open !== null && canSwitchSessionProvider({
    ready: store.historyReady && store.runReady,
    sessionState: store.sessionState,
    readonlyReason: store.readonlyReason,
    taskId: store.taskId,
    hasHistory: store.turns.length > 0 || store.hasEarlier || store.lastTurn !== null,
    hasPendingInput: hasPendingMessages || store.failedSend !== null,
    busy: store.working || store.sending || store.recovering,
  });
  const managed = useManagedProviders(
    transport,
    unauthorized,
    openTarget?.kind === 'draft' || canSwitchProvider,
    source.executionTargetId,
  );
  const threadAvailable = open !== null && (store.historyReady || openTurns.length > 0 || hasPendingMessages || store.stopFeedback !== null);
  const threadPresented = useContentAdmission(open?.id ?? null, threadAvailable);
  const outgoingPreview = open === null || threadPresented ? undefined : openTurns.findLast((entry): entry is ConversationTurn & { author: 'you' | 'human' | 'unknown' } =>
    isUserConversationTurn(entry) && (entry.text !== '' || (entry.attachments?.length ?? 0) > 0));
  const conversationBodyVisible = hasPendingMessages || (threadPresented ? openTurns.length > 0 : outgoingPreview !== undefined);
  const sideSourceReady = threadPresented && store.historyReady;
  /* While an Edit is held nothing else acts on the conversation; its replace, once sent, blocks as any send does. */
  const respondable = canContinue;
  const drawerResize = useConversationDrawerResize();
  // Receipts compare the row's completion time, not `updatedAt`, which also moves
  // when the reader queues a message. `null` is never unread.
  const openActivity = rows.find(row => row.id === open?.id);
  const visibleConversation = panePresented && threadPresented && store.historyReady && !store.historyLoading && store.historyError === null;
  const openCompletedAt = openActivity?.lastTurnCompletedAt ?? null;
  useViewReadReceipt('track', panePresented && openRowId !== null ? imageTrackId : null, visibleConversation, openRowId ?? undefined);
  useViewReadReceipt('conversation', openCompletedAt === null ? openActivity?.id ?? null : null, visibleConversation, openActivity?.id);
  useReadReceipt('conversation', openCompletedAt === null ? null : openActivity?.id ?? null, openCompletedAt,
    visibleConversation && receipts.ready);

  /* Only this route's slot is visible, reopenable or sendable here. */
  const draft = useConversationDraft(sourceScopeId);
  const creating = draft?.creating ?? false;
  const changeDraftAttachments = (change: (current: AttachmentDraft) => Required<AttachmentDraft>) => {
    if (draft === null) return;
    registry.editDraft(draft, current => current.creating || current.submitted !== null
      ? current : { ...current, ...change(current) });
  };
  const draftAttachments = usePlannerAttachments(draft ?? {}, changeDraftAttachments);
  const draftLocked = creating || draft?.submitted != null;
  const draftFocus = useMemo(() => ({ key: draft?.key ?? null, handle: createRef<ComposerFocusHandle>() }), [draft?.key]);
  // Rekey keeps this scope's event channel, but only the actual current attempt
  // may hand focus to its adopted row. Its UI handle stays bound to that key.
  const onAdoptDraft = useCommittedCallback(sourceScopeId, (from: ConversationDraftId, conversationId: string) => {
    if (from.scopeId !== sourceScopeId || from.key !== draftFocus.key) return;
    if (openTarget?.kind === 'draft' && panePresented && options?.enabled !== false && draftFocus.handle.current?.ownsFocus()) {
      setComposerFocusFor(conversationId);
      setComposerFocusRequest(count => count + 1);
    }
  });
  const discardUnsentDraft = registry.discardUnsentDraft;
  /* The new conversation's composer lives in the registry per Track, so closing, `+` and leaving keep its words. */
  const { editNewConversationComposer } = registry;
  const setNewConversationText = useCallback<Dispatch<SetStateAction<string>>>((action) => {
    editNewConversationComposer(sourceScopeId, (current) => typeof action === 'function' ? action(current) : action);
  }, [editNewConversationComposer, sourceScopeId]);

  useConversationDraftRetention({ discardUnsentDraft, sourceScopeId });

  const { start, startWithMessage, withDraft, sendDraft, retryDraft, sendAsNewConversation, closeDrawer } = createConversationDraftActions({
    registry, draft, creating, source, sourceScopeId,
    defaultProvider: source.defaultProvider,
    managedProviders: managed.answers,
    recheckManagedProviders: managed.recheck,
    openDraft: () => { options?.onPresent?.(); setComposerFocusRequest(count => count + 1); setOpenTarget({ kind: 'draft' }); }, closeView: () => setOpenTarget(null),
    onGone: () => go({ name: 'today' }),
    onAdopt: onAdoptDraft,
  });
  const startAnother = start;

  useRequestedConversationOpen({ registry, rows, setOpenTarget, requestComposerFocus, inline: options?.inline });

  useConversationEscape({ open: panePresented ? open : null, store });

  /* A draft belonging to another Track is not open here: `draft` is read only
     from this route's provider slot. */
  const contextSourceId = draft?.side?.source_card_id ?? open?.sourceCardId;
  const contextSource = source.rows.find((row) => row.id === contextSourceId);
  const draftOpen = options?.enabled !== false && openTarget?.kind === 'draft' && draft !== null;

  useConversationDraftAutoSend({ draftOpen, draft, creating, registry, sendDraft });

  const existingId = open?.id ?? null;
  const retrySend = useCommittedCallback(existingId, () => {
    if (open !== null && store.failedSend !== null && store.retrySend(store.failedSend.key)) focusComposer(open.id);
  });
  const threadReadingView = useThreadReadingView(composerId);
  const historyPrefetch = useMemo(() => ({ active: panePresented, cursor: store.earlierCursor,
    busy: store.historyLoading, failed: store.historyError !== null, load: store.loadEarlier }),
  [panePresented, store.earlierCursor, store.historyLoading, store.historyError, store.loadEarlier]);
  const newConversation = useCommittedCallback(existingId, startAnother);
  const interrupt = useCommittedCallback(existingId, store.interrupt);
  const compact = useCommittedCallback(existingId, store.compact);
  const deleteQueuedEntry = useCommittedCallback(existingId, store.deleteQueuedEntry);
  const steerQueuedEntry = useCommittedCallback(existingId, (entry: PendingQueueEntry) => {
    const steer = store.steerQueuedEntry;
    if (steer === undefined) return Promise.reject(new Error('Steering is no longer available in this view.'));
    return steer(entry);
  });
  const setModel = useCommittedCallback(existingId, store.setModel);
  const setPermissionMode = useCommittedCallback(existingId, store.setPermissionMode);
  const [submission, setSubmission] = useState<Readonly<{ conversationId: string; request: number }> | null>(null);
  /* Only a new admitted op asks the shown thread to follow. Retries retain their
     key and reading place; pending work on mount is not a fresh local press. */
  const submitMessage = useCommittedCallback(existingId, (...args: Parameters<typeof store.send>) => {
    const sent = store.send(...args);
    if (sent !== null) setSubmission((previous) => ({ conversationId: args[0], request: (previous?.request ?? 0) + 1 }));
    return sent;
  });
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
  const sendText = useCommittedCallback(existingId, (text: string) => {
    if (open === null) return false;
    const refs = registry.composerOf(open.id).refs ?? NO_DRAFT_REFS;
    const payload = refs.length > 0 ? serializeMessageWithRefs(refs, text) : text;
    if (submitMessage(open.id, payload, attachments.items, true) === null) return false;
    if (refs.length > 0) editComposer(open.id, (current) => ({ ...current, refs: NO_DRAFT_REFS }));
    options?.onAdmittedMessage?.(open.id);
    return true;
  });
  const regenerateMessage = useCommittedCallback(existingId, async (message: ConversationTurn) => {
    if (open !== null) await submitMessage(open.id, message.text, message.attachments ?? [], false);
  });
  const sideQuestion = useCommittedCallback(existingId, (question: string) => {
    if (open === null || options?.onSide === undefined || !sideSourceReady) return false;
    return options.onSide(open, store.turns, question);
  });
  const conversationApprovals = useMemo(
    () => approvalsForSession(source.pendingApprovals, openRowId, store.pendingApprovals),
    [ source.pendingApprovals, openRowId, store.pendingApprovals],
  );
  const conversationAsks: readonly OpenAsk[] = store.pendingInteractions?.flatMap(interaction => interaction.kind === 'ask' && interaction.canRespond
    ? [{ askId: interaction.id, delivery: 'wake' as const, questions: interaction.questions?.map(question => ({ title: question.question, options: question.options })) ?? [] }] : []) ?? NO_ASKS;
  /* Read field by field: the control is rebuilt each render, and the composer's memo keys on what it shows. */
  const decideApproval = useCommittedCallback(existingId, (approval: PendingApproval, optionId: string) =>
    source.decideApproval(approval, optionId));
  const answerAsk = useCommittedCallback(existingId, (askId: import('../../../../core/domain/activity.ts').AskId, answers: readonly AskAnswer[]) =>
    store.answerAsk(askId, answers));
  const attach = useCommittedCallback(existingId, attachments.attach);
  const removeAttachment = useCommittedCallback(existingId, attachments.remove);
  const { items: attachmentItems, error: imageError, atCapacity } = attachments;
  const composerAttachments = useMemo(() => ({ items: attachmentItems, error: imageError, atCapacity, attach, remove: removeAttachment }),
    [attachmentItems, imageError, atCapacity, attach, removeAttachment]);
  const canSteer = store.steerQueuedEntry !== undefined;
  const [pendingPresentation, setPendingPresentation] = useState<Readonly<{ conversationId: string | null; visible: boolean }> | null>(null);
  const pendingPresenceChanged = useCallback((visible: boolean) => {
    if (shownComposer.current !== existingId) return;
    setPendingPresentation(previous => previous?.conversationId === existingId && previous.visible === visible
      ? previous : { conversationId: existingId, visible });
  }, [existingId]);
  const pendingMessages = useMemo(() => <PendingQueue key={existingId}
    entries={store.pendingQueue} pendingInputCount={0} overflow={0} sending={store.pendingSends} queueDisplayAccounting={store.queueDisplayAccounting}
    busy={!threadPresented || store.sending || store.queueWriteOut || store.readonlyReason !== null} onDelete={deleteQueuedEntry}
    onPresenceChange={pendingPresenceChanged} onSteer={canSteer ? steerQueuedEntry : undefined} onOpenRef={openMessageRef} />,
  [existingId, threadPresented, store.pendingQueue, store.pendingSends, store.queueDisplayAccounting, store.sending, store.queueWriteOut, store.readonlyReason,
    deleteQueuedEntry, pendingPresenceChanged, canSteer, steerQueuedEntry, openMessageRef]);
  const scopePermissionModes = useMemo(
    () => permissionModesForProvider(managedProvidersQuery.data, activeProvider),
    [managedProvidersQuery.data, activeProvider],
  );
  const hasSideConversation = options?.onSide !== undefined;
  const composerView = useMemo(() => ({
    compact: compact,
    compacting: store.compacting,
    manualCompactSupported: store.manualCompactSupported,
    attachmentsSupported: store.attachmentsSupported,
    contextUsage: store.contextUsage,
    historyReady: store.historyReady,
    interrupt: interrupt,
    model: store.model,
    modelCatalog: store.modelCatalog,
    modelDefaultAvailable: store.modelDefaultAvailable,
    modelChangeDisabled: store.modelChangeDisabled,
    permissionChangeDisabled: store.permissionChangeDisabled,
    permissionMode: store.permissionMode,
    sendBlocked: store.sendBlocked,
    composerBlocked: store.composerBlocked,
    sending: store.sending,
    canQueueWhileRunning: store.canQueueWhileRunning,
    setModel: setModel,
    setPermissionMode: setPermissionMode,
    stopping: store.stopping,
    working: store.working
  }), [compact, store.compacting, store.manualCompactSupported, store.attachmentsSupported, store.contextUsage, store.historyReady, interrupt, store.model, store.modelCatalog, store.modelDefaultAvailable, store.modelChangeDisabled, store.permissionChangeDisabled,
    store.permissionMode, store.sendBlocked, store.composerBlocked, store.sending, store.canQueueWhileRunning, setModel, setPermissionMode, store.stopping, store.working]);
  const permissionOptions = store.permissionOptions ?? scopePermissionModes;
  const permissionControl = useMemo(() => resolvePermissionControl({
    storedMode: composerView.permissionMode,
    providerModes: permissionOptions,
    metadataLoaded: store.permissionOptions !== null || managedProvidersQuery.data !== undefined,
    isDisabled: !composerView.historyReady || composerView.permissionChangeDisabled,
  }), [composerView.permissionMode, permissionOptions, store.permissionOptions, managedProvidersQuery.data,
    composerView.historyReady, composerView.permissionChangeDisabled]);
  const replacing = false;
  const editingQueue = false;
  const changeComposer = setComposerText;
  const draftOnly = options?.workspace?.waiting === true;
  const composerStop = !draftOnly && store.canStop ? composerView.interrupt : undefined;
  const plannerCommands = plannerRow?.commands;
  const memorySave = useMemorySaveControl({
    transport,
    unauthorized,
    trackId: scope?.id ?? source.rememberOn,
    eligible: plannerRow !== null && !plannerRow.hideMemoryCommand && memoryAreaId !== false,
    hasUserArea: typeof memoryAreaId === 'string',
    trackClosed: source.trackClosed || store.readonlyReason === 'track_closed',
    sendBlocked: store.sendBlocked,
    draftOnly,
    openConversationId: open?.id ?? null,
    submitMessage,
  });
  const switchPlanner = usePlannerSwitchControl(transport, unauthorized, scope);
  const canSwitchPlanner = scope !== null && scope.isLead !== true;
  const plannerSwitchBinding = useMemo(() => canSwitchPlanner
    ? { execute: switchPlanner } : undefined, [canSwitchPlanner, switchPlanner]);
  const recover = useCommittedCallback(existingId, (mode: 'reconnect' | 'reset_context') => store.recover(mode));
  const commandEnabled = useCallback((command: 'stop' | 'compact' | 'reconnect' | 'reset') =>
    conversationCommandEnabled(command, store.sessionState, store.readonlyReason, store.unknownDetail, store.recovering, {
      canStop: store.canStop, manualCompactSupported: store.manualCompactSupported,
      canResetContext: true,
    }), [store.sessionState, store.readonlyReason, store.unknownDetail, store.recovering, store.canStop,
      store.manualCompactSupported]);
  const paneCommands = useMemo(() => composerCommands({
    ...conversationCommandBindings({
      newConversation: allowNewConversation ? newConversation : undefined,
      compact: composerView.manualCompactSupported && composerView.historyReady ? composerView.compact : undefined,
      side: !hasSideConversation || !composerView.historyReady ? undefined : sideQuestion,
      sideHidden: options?.showSideCommand === false,
      sideUnavailableReason: sideSourceReady ? undefined : 'Side conversations are not available here yet.',
      terminal: onTerminal, compactViewport: compactComposer, openFile: source.openFileCommand,
    }),
    ...plannerCommands?.(composerStop),
    mem: memorySave.commandBinding,
    primary: plannerSwitchBinding,
    ...Object.fromEntries((['stop', 'compact', 'reconnect', 'reset'] as const).map(command => [command, {
      execute: () => { if (!commandEnabled(command)) return;
        if (command === 'stop') interrupt(); else if (command === 'compact') compact();
        else recover(command === 'reset' ? 'reset_context' : 'reconnect'); },
      unavailableReason: commandEnabled(command)
        ? undefined : 'Unavailable in the current conversation state',
    }])),
  }), [allowNewConversation, options?.showSideCommand, newConversation, composerView.manualCompactSupported, composerView.historyReady,
    composerView.compact, source.openFileCommand, hasSideConversation, sideQuestion, sideSourceReady, onTerminal, compactComposer, plannerCommands, composerStop,
    memorySave.commandBinding, plannerSwitchBinding, interrupt, compact, recover, commandEnabled]);
  const sessionModelGroups = useMemo<readonly ModelGroup<AgentProvider>[]>(() => {
    const currentGroup: ModelGroup<AgentProvider> = {
      provider: activeProvider,
      catalog: composerView.modelCatalog,
      availability: null,
      defaultAvailable: composerView.modelDefaultAvailable,
    };
    if (!canSwitchProvider || managed.groups.length === 0) return [currentGroup];
    const groups: ModelGroup<AgentProvider>[] = managed.groups.map((group) => ({
      provider: group.provider,
      catalog: group.provider === activeProvider ? (group.catalog ?? composerView.modelCatalog) : group.catalog,
      availability: group.availability,
      acceptsUnavailableBlankTrack: true,
      ...(group.provider === activeProvider ? { defaultAvailable: composerView.modelDefaultAvailable } : {}),
    }));
    if (!groups.some((group) => group.provider === activeProvider)) {
      groups.unshift(currentGroup);
    }
    return groups;
  }, [activeProvider, canSwitchProvider, composerView.modelCatalog, composerView.modelDefaultAvailable, managed.groups]);
  const sessionConfigurationControls = useMemo(() => <>
    <ModelPill key={`model-${existingId}`}
      groups={sessionModelGroups}
      provider={activeProvider}
      selection={composerView.model}
      onChange={(next, nextProvider) => composerView.setModel(next, canSwitchProvider ? nextProvider : undefined)}
      isDisabled={!composerView.historyReady || composerView.modelChangeDisabled}
      appliesNextTurn={composerView.working}
    />
    {permissionControl.visible && (
      <ConversationApprovalControl key={`approvals-${existingId}`}
        mode={permissionControl.mode}
        options={permissionControl.options}
        change={composerView.setPermissionMode}
        disabled={permissionControl.isDisabled}
      />
    )}
  </>, [existingId, sessionModelGroups, activeProvider, canSwitchProvider, composerView, permissionControl]);

  const openConversation = useCommittedCallback(sourceScopeId, (conversation: Conversation) => {
    options?.onPresent?.();
    requestComposerFocus(conversation.id);
    setOpenTarget({ kind: 'row', id: conversation.id });
  });
  const addDraftRef = useCommittedCallback(sourceScopeId, (ref: PergaRef) => {
    const refKey = pergaRefKey(ref);
    const appendRef = (currentRefs: readonly PergaRef[] | undefined): readonly PergaRef[] => {
      const existing = currentRefs ?? NO_DRAFT_REFS;
      return existing.some((item) => pergaRefKey(item) === refKey) ? existing : [...existing, ref];
    };
    const appendToExisting = (conversationId: string) => {
      editComposer(conversationId, (current) => {
        const nextRefs = appendRef(current.refs);
        return nextRefs === current.refs ? current : { ...current, refs: nextRefs };
      });
    };
    const appendToDraft = (targetDraft: NonNullable<typeof draft>) => {
      if (targetDraft.creating || targetDraft.submitted !== null) return;
      registry.editDraft(targetDraft, (current) => {
        if (current.creating || current.submitted !== null) return current;
        const nextRefs = appendRef(current.refs);
        return nextRefs === current.refs ? current : { ...current, refs: nextRefs };
      });
    };

    if (open !== null) {
      options?.onPresent?.();
      requestComposerFocus(open.id);
      appendToExisting(open.id);
      return;
    }
    if (draftOpen && draft !== null) {
      options?.onPresent?.();
      setComposerFocusRequest((count) => count + 1);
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
    start();
    const created = registry.draftOf(sourceScopeId);
    if (created !== null) appendToDraft(created);
  });
  const unreadIds = useMemo(() => new Set(rows.filter(row => receipts.isUnread('conversation', row.id,
    row.lastTurnCompletedAt ?? null)).map(row => row.id)), [rows, receipts]);
  const currentId = open?.id ?? dockRowId;
  const otherSources = source.activitySources?.filter(({ target }) =>
    target.kind === 'workspace' || currentId === null || target.sessionId !== currentId) ?? [];
  const revealActivity = options?.inline === true || options?.embedded?.active === true
    ? undefined : options?.onRevealActivitySource;
  const otherConversationState = [
    ...rows.filter(row => row.id !== currentId && row.archivedAt == null).map(row => {
      const card = source.cards[row.id];
      return card === undefined ? 'quiet' : cardActivityState(card);
    }),
    ...otherSources.filter(item => item.target.kind === 'conversation').map(item => item.state),
  ].reduce<ActivityState>((top, state) => (activityOrder[state] < activityOrder[top] ? state : top), 'quiet');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const mobileRoleSlotEnabled = mobileSheet || compactComposer;
  if (!mobileRoleSlotEnabled && switcherOpen) setSwitcherOpen(false);
  const activeDockRow = dockRowId === null ? null : rows.find((row) => row.id === dockRowId) ?? null;
  const mobileRoleSlot = useMemo(
    () => mobileConversationRoleSlot(mobileRoleSlotEnabled, open ?? activeDockRow, () => setSwitcherOpen(true), otherConversationState),
    [mobileRoleSlotEnabled, open, activeDockRow, otherConversationState],
  );
  const mobileMetaBar = useMemo(() => (
    !mobileSheet ? undefined : (
      <MobileConversationMetaBar
        sessionKey={existingId ?? 'none'}
        groups={sessionModelGroups}
        provider={activeProvider}
        selection={composerView.model}
        onChangeModel={(next, nextProvider) => composerView.setModel(next, canSwitchProvider ? nextProvider : undefined)}
        modelDisabled={!composerView.historyReady || composerView.modelChangeDisabled}
        appliesNextTurn={composerView.working}
        permission={permissionControl.visible ? {
          mode: permissionControl.mode,
          options: permissionControl.options,
          onChange: (mode) => { void composerView.setPermissionMode(mode); },
          disabled: permissionControl.isDisabled,
        } : undefined}
        attachments={composerAttachments}
        attachmentsAvailable={composerView.attachmentsSupported}
        attachDisabled={editingQueue || composerView.sendBlocked || !composerView.historyReady || replacing}
      />
    )
  ), [mobileSheet, existingId, sessionModelGroups, activeProvider, canSwitchProvider, composerView, permissionControl, composerAttachments, editingQueue, replacing]);

  const composerNode = useMemo(() => existingId === null ? null : (
            <ConversationComposer target={{ kind: 'card', id: existingId }} layout={mobileSheet ? 'mobile' : 'standard'}
              /* Read at mount only, which is what makes it one-shot; the flag is dropped
                               when the drawer closes. */
              focusOnMount={panePresented && composerFocusFor === existingId}
              focusRequest={composerFocusRequest}
              changeText={changeComposer}
              disabled={composerView.composerBlocked || replacing}
              sendDisabled={draftOnly || composerView.sendBlocked}
              sendWaiting={composerView.sending}
              /* Admission transfers these previews to the conversation outbox. */
              commands={paneCommands}
              onSend={sendText}
              canQueueWhileRunning={composerView.canQueueWhileRunning}
              allowEmptyText={!editingQueue && (composerAttachments.items.length > 0 || activeDraftRefs.length > 0)}
              emptyTextSendLabel={composerAttachments.items.length === 0 && activeDraftRefs.length > 0 ? 'Send quote' : 'Send image'}
              onFiles={editingQueue || !composerView.attachmentsSupported || composerView.sendBlocked || draftOnly
                ? undefined : composerAttachments.attach}
              /* Questions, quoted references, and attachments belong to the composer; waiting messages follow the running status. */
              drawer={(
                <>
                  <ComposerRefStrip
                    items={activeDraftRefItems}
                    onOpen={openDraftRefById}
                    onRemove={removeDraftRef}
                    disabled={editingQueue || replacing}
                  />
                  <ComposerAttachmentStrip items={composerAttachments.items} error={composerAttachments.error} onRemove={composerAttachments.remove} />
                </>
              )}
              /* Renders nothing until the harness has reported a usage frame. */
              sendAdornment={mobileSheet ? undefined : <ContextRing usage={composerView.contextUsage} />}
              /* `stopping` keeps Stop shown while the interrupt is in flight; `interrupt()`
                               already refuses a second one. */
              onStop={composerStop}
              mentionTrigger={mentionTrigger}
              mobileMetaBar={mobileMetaBar}
              mobileRoleSlot={mobileRoleSlot}
              /* The kernel reads the selection when it hands a batch to codex, so a change
                               lands on the next turn not yet issued; a REFUSED turn is re-issued and
                               reads it again. */
              footerActions={(
                /* The same controls can live in a desktop sidebar or the phone's options panel. */
                <HStack gap={1} align="center" wrap="wrap" className={footerStyles.group}>
                  <PlannerAttachButton
                    attachments={composerAttachments}
                    available={composerView.attachmentsSupported}
                    disabled={editingQueue || composerView.sendBlocked || !composerView.historyReady || replacing}
                  />
                  {sessionConfigurationControls}
                </HStack>
              )}
            />
  ), [existingId, mobileSheet, panePresented, composerFocusFor, composerFocusRequest, changeComposer, composerView, draftOnly,
    paneCommands, composerStop, replacing, editingQueue,
    sendText, composerAttachments, activeDraftRefs.length, activeDraftRefItems, openDraftRefById, removeDraftRef, mentionTrigger, sessionConfigurationControls, mobileMetaBar, mobileRoleSlot]);

  const { actionArea, mcpNotice, changeArchive } = useConversationActionArea({ open, options, store, shownComposer, existingId,
    conversationAsks, conversationApprovals, decideApproval, answerAsk, retrySend, focusComposer });

  const centeredEmpty = options?.embedded?.active === true && open !== null && openTurns.length === 0
    && (store.historyReady || (open.hasItems === false && open.state === 'idle'))
    && !hasPendingMessages && !(pendingPresentation?.conversationId === existingId && pendingPresentation.visible)
    && !store.sending && !store.working && store.failedSend === null;

  const mobileSubtitle = mobileConversationSubtitle(open, draftOpen, scope?.title);

  const renderDrawer = (resizeGroup: PaneResizeGroup | null = null) => (
      <>
      <ConversationSurface
        embedded={options?.embedded}
        centerEmptyComposer={centeredEmpty}
        mobileSheet={mobileSheet}
        focusInput={panePresented && (draftOpen || (open !== null && composerFocusFor === open.id))}
        contextTitle={scope?.title}
        mobileSubtitle={mobileSubtitle}
        titleActions={memorySave.headerButton}
        sessionHeader={open === null ? undefined : <ConversationSessionHeader session={store.session} state={store.sessionState}
          taskId={store.taskId} readonlyReason={store.readonlyReason} workerPaused={store.workerPaused} mcpHealth={store.mcpHealth}
          activitySwitcher={compactViewport || revealActivity === undefined ? undefined
            : { conversations: store.conversations, currentId: open.id, otherSources, trackTitle: scope?.title, onSelect: openConversation, onReveal: revealActivity }}
          childSwitcher={directChildren.length === 0 ? undefined : { conversations: directChildren, onSelect: openConversation }}
          compactEnabled={commandEnabled('compact') && store.manualCompactSupported}
          resetEnabled={commandEnabled('reset')}
          onCompact={compact} onReset={() => store.recover('reset_context')}
          onArchive={store.session?.isLead === true || store.taskId != null || options?.onArchive === undefined || (store.readonlyReason !== null && !store.canReopen) ? undefined : () => changeArchive(store.readonlyReason !== 'archived')} />}
        resizeGroup={resizeGroup}
        id={open === null ? undefined : `conversation-${open.id}`}
        inline={options?.inline}
        stacked={options?.stacked}
        companion={options?.companion}
        companionVisible={options?.companionVisible}
        retainCompanion={options?.retainCompanion}
        closeLabel={options?.inline === true ? 'Close side conversation' : 'Close conversation'}
        open={open !== null || draftOpen}
        /* A draft has no name yet, and naming it after the words being typed
           would rename the drawer on every keystroke. */
        title={options?.title ?? (options?.inline === true ? `Side conversation · ${providerPresentation(open?.provider ?? draft?.provider ?? activeProvider).label}`
          : open !== null ? conversationDisplayTitle(open, scope?.title) : draftOpen ? 'Untitled' : '')}
        titleDialogAction={open !== null && requestRename !== undefined && options?.inline !== true && options?.title === undefined
          ? { label: 'Rename conversation', onOpen: () => requestRename(open) } : undefined}
        mobileBackLabel={options?.reportComposer?.returnLabel ?? 'Conversations'}
        onClose={closeDrawer}
        resize={options?.resizable === false ? undefined : drawerResize}
        footer={draftOpen ? (
          <>
            {/* The strip is welded to the well's top edge, so it renders before the composer. */}
            {draft != null && (draft.error != null || draft.remedy !== null) && (
              <ChatFooterNotice>
                {draft.error != null && <ChatFooterError message={draft.error} />}
                {draft.remedy === 'retry' && (
                  <ChatFooterRemedy disabled={creating} onClick={() => {
                    draftFocus.handle.current?.focus();
                    if (retryDraft()) setComposerFocusRequest(count => count + 1);
                  }}>Try again</ChatFooterRemedy>
                )}
                {draft.remedy === 'new-conversation' && (
                  <ChatFooterRemedy disabled={creating} onClick={() => { if (sendAsNewConversation()) setComposerFocusRequest(count => count + 1); }}>
                    Send as a new conversation
                  </ChatFooterRemedy>
                )}
              </ChatFooterNotice>
            )}
            {(() => {
              const draftPermissionControl = resolvePermissionControl({
                storedMode: draft.permissionMode,
                providerModes: permissionModesForProvider(managed.answers, draft.provider),
                metadataLoaded: managed.answers !== undefined,
                isDisabled: draftLocked,
              });
              const changeDraftModel = (model: ModelSelection, provider: AgentProvider) => withDraft(draft, current => {
                if (current.creating || current.submitted !== null) return current;
                return {
                  ...current,
                  model,
                  provider,
                  permissionMode: permissionModeAfterProviderChange(current.provider, provider, current.permissionMode),
                };
              });
              const changeDraftPermission = (permissionMode: string) => withDraft(draft, current =>
                current.creating || current.submitted !== null ? current : { ...current, permissionMode });
              const modelDisabled = draftLocked;
              return (
                /* Initial submit hands words to the held draft, including refusal; only recovery uses the takeover boolean. */
                <ConversationComposer commands={conversationCommands({ terminal: onTerminal, openFile: source.openFileCommand, compactViewport: compactComposer, newConversation: allowNewConversation ? startAnother : undefined })} target={{ kind: 'scope', id: sourceScopeId }} layout={mobileSheet ? 'mobile' : 'standard'} disabled={creating} sendWaiting={creating} onSend={text => {
                  const refs = draft.refs ?? NO_DRAFT_REFS;
                  const payload = refs.length > 0 ? serializeMessageWithRefs(refs, text) : text;
                  sendDraft(payload);
                }}
                  focusOnMount={panePresented} focusRequest={composerFocusRequest} focusHandle={draftFocus.handle}
                  mentionTrigger={mentionTrigger}
                  changeText={setNewConversationText}
                  allowEmptyText={draftAttachments.items.length > 0 || activeDraftRefs.length > 0}
                  emptyTextSendLabel={draftAttachments.items.length === 0 && activeDraftRefs.length > 0 ? 'Send quote' : 'Send image'}
                  onFiles={draftLocked ? undefined : draftAttachments.attach}
                  drawer={(
                    <>
                      <ComposerRefStrip
                        items={activeDraftRefItems}
                        onOpen={openDraftRefById}
                        onRemove={removeDraftRef}
                        disabled={draftLocked}
                      />
                      <ComposerAttachmentStrip items={draftAttachments.items} error={draftAttachments.error} onRemove={draftAttachments.remove} disabled={draftLocked} />
                    </>
                  )}
                  /* Menu membership and readiness come from the managed backend declarations. */
                  mobileMetaBar={mobileSheet ? (
                    <MobileConversationMetaBar
                      sessionKey={draft.key}
                      groups={managed.groups}
                      provider={draft.provider}
                      selection={draft.model}
                      onChangeModel={changeDraftModel}
                      modelDisabled={modelDisabled}
                      appliesNextTurn={false}
                      permission={draftPermissionControl.visible ? {
                        mode: draftPermissionControl.mode,
                        options: draftPermissionControl.options,
                        onChange: changeDraftPermission,
                        disabled: draftPermissionControl.isDisabled,
                      } : undefined}
                      attachments={draftAttachments}
                      attachmentsAvailable
                      attachDisabled={draftLocked}
                    />
                  ) : undefined}
                  footerActions={mobileSheet ? undefined : (
                    <HStack gap={1} align="center" wrap="wrap" className={footerStyles.group}>
                      <PlannerAttachButton attachments={draftAttachments} available disabled={draftLocked} />
                      <ModelPill groups={managed.groups} provider={draft.provider} selection={draft.model}
                        effortControl="separate" onChange={changeDraftModel} isDisabled={modelDisabled} />
                      {draftPermissionControl.visible && (
                        <PermissionModePill
                          mode={draftPermissionControl.mode}
                          options={draftPermissionControl.options}
                          onChange={changeDraftPermission}
                          isDisabled={draftPermissionControl.isDisabled}
                        />
                      )}
                    </HStack>
                  )} />
              );
            })()}
          </>
        ) : open === null ? undefined : (
          <>
            {memorySave.notice}
            {mcpNotice}
            {revealActivity !== undefined && <CrossSessionAttention sources={otherSources} onReveal={revealActivity} />}
            {actionArea}
            {store.readonlyReason === null && !coldReadonly && composerNode}
            {store.readonlyReason === 'waiting_task' && <HStack gap={1} align="center" wrap="wrap" className={footerStyles.group}>
              {sessionConfigurationControls}
            </HStack>}
          </>
        )}
      >

        {(draft?.side !== undefined && draftOpen || open?.sourceCardId !== undefined) && (
          <p>From {contextSource === undefined ? 'an earlier conversation' : conversationName(contextSource)}.
            {' '}Uses a snapshot of loaded text, not complete history. Choose the backend before sending.</p>
        )}
        {/* Keep the submitted draft visible after the composer clears its field. */}
        {draftOpen && draft?.text != null && draft.text !== '' && <OutgoingMessage speaker="you" text={draft.text} mobile={compactViewport} onOpenRef={openMessageRef} />}
        {draftOpen && draft?.submitted?.attachments?.length ? <MessageImages attachments={draft.submitted.attachments} /> : null}
        {open !== null && (
          <>
            {!conversationBodyVisible && !store.historyReady && store.historyError === null && (
              <LoadingStatus>Loading conversation…</LoadingStatus>
            )}
            {/* Keyed on the conversation: the drawer stays mounted across a switch, and
                          without the key `ChatThread`'s follow-the-newest refs and rail state
                          would be A's applied to B. */}
            {/* The shell can show the outgoing preview before the thread is admitted. */}
            {!threadPresented && outgoingPreview !== undefined && <>
              {outgoingPreview.text !== '' && <OutgoingMessage speaker={outgoingPreview.author} text={outgoingPreview.text} mobile={compactViewport} renderMemoryMention={renderMemoryMention} onOpenRef={openMessageRef} />}
              {outgoingPreview.attachments?.length ? <MessageImages attachments={outgoingPreview.attachments} /> : null}
            </>}
            {!threadPresented && hasPendingMessages && pendingMessages}
            {threadPresented && !centeredEmpty && (
              <ChatThread historyPrefetch={historyPrefetch} readingView={threadReadingView} key={open.id} pendingMessages={pendingMessages}
                density={options?.embedded?.active ? 'document' : 'compact'}
                conversation={open}
                imageFiles={imageFiles}
                renderLink={chatLinks.renderLink}
                renderMemoryMention={renderMemoryMention}
                onOpenRef={openMessageRef}
                turns={openTurns} lastSessionTurn={store.lastTurn} sessionTurns={store.sessionTurns}
                runtimeStatus={store.runtimeStatus}
                runtimeTasks={store.runtimeTasks}
                sending={store.sending}
                submissionRequest={submission?.conversationId === open.id ? submission.request : 0}
                pending={store.working}
                cards={source.cards}
                stalled={(store.sessionState === 'unknown')}
                statusLoading={store.runLoading}
                copyText={writeClipboardText}
                regenerateMessage={respondable
                  ? regenerateMessage
                  : undefined}
                editMessage={undefined}
                canContinue={canContinue}
              />
            )}
          </>
        )}
        {chatLinks.sourceDrawer}
      </ConversationSurface>
      {(mobileSheet || compactComposer) && (
        <ConversationSwitcherSheet
          open={switcherOpen}
          onClose={() => setSwitcherOpen(false)}
          conversations={store.conversations}
          selectedId={currentId}
          cards={source.cards}
          unreadIds={unreadIds}
          activitySources={source.activitySources}
          trackTitle={scope?.title}
          onSelect={openConversation}
          onNew={allowNewConversation ? start : undefined}
        />
      )}
      {renameTarget !== null && onRename !== undefined && <RenameConversationDialog
        key={renameTarget.id} conversation={renameTarget} onRename={onRename} onClose={() => setRenameTarget(null)} />}
      </>
  );

  const markAllRead = useCommittedCallback(sourceScopeId, () => {
    for (const row of rows) {
      if (unreadIds.has(row.id)) receipts.markRead('conversation', row.id, row.lastTurnCompletedAt ?? 0);
    }
  });
  const listProps = useMemo(() => ({
    conversations: store.conversations, cards: source.cards, unreadIds, activeId: existingId,
    showTrack: options?.showTrack ?? true, onOpen: openConversation, onArchive: options?.onArchive, onRequestRename: requestRename,
  }), [store.conversations, source.cards, unreadIds, existingId, options?.showTrack, options?.onArchive, requestRename, openConversation]);
  const mobileList = useMemo(() => <ChatList {...listProps} variant="mobile-page" />, [listProps]);
  const contextList = useMemo(() => <ChatList {...listProps} context />, [listProps]);

  const dockViewId = JSON.stringify([sourceScopeId, dockRowId]);
  const openDockHistory = useCommittedCallback(dockViewId, () => {
    if (dockRowId !== null) {
      requestComposerFocus(dockRowId);
      setOpenTarget({ kind: 'row', id: dockRowId });
    } else start();
  });
  const setDockText = useCommittedCallback(dockViewId, (text: SetStateAction<string>) => {
    if (dockRowId === null) setNewConversationText(text);
    else setComposerText(text);
  });
  const sendFromDock = useCommittedCallback(dockViewId, (text: string) => {
    if (dockRowId !== null) {
      if (submitMessage(dockRowId, text, registry.composerOf(dockRowId).attachments, true) !== null) {
        setOpenTarget({ kind: 'row', id: dockRowId });
      }
    } else if (startWithMessage(text)) setNewConversationText('');
  });

  return {
    dock: compactComposer ? <ConversationDock target={dockRowId === null ? { kind: 'scope', id: sourceScopeId } : { kind: 'card', id: dockRowId }}
      commands={dockRowId === null ? conversationCommands({ compactViewport: true, openFile: source.openFileCommand }) : paneCommands}
      roleSlot={mobileRoleSlot}
      onChange={setDockText} onSend={sendFromDock} onBeginInput={openDockHistory}
      disabled={archived || options?.reportComposer?.ready === false || (dockRowId !== null && (store.sendBlocked || !store.historyReady || !store.runReady))} /> : undefined,
    selectedConversationId: draftOpen ? null : open?.id ?? dockRowId,
    isOpen: open !== null || draftOpen,
    close: closeDrawer,
    mobileList,
    contextList,
    markAllRead: unreadIds.size === 0 ? undefined : markAllRead,
    openConversation,
    addDraftRef,
    startConversation: start,
    requestRename,
    drawer: renderDrawer(),
    drawerFor: renderDrawer,
  };
}
