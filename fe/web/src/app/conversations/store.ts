import { conversationStopTurn } from '../../../../core/domain/conversation-action.ts';
import { formatSessionContextUsage } from '../../../../core/domain/session-context-usage.ts';
import { NotSentError } from '../../../../core/domain/failure-class.ts';
import { sessionModelCatalog } from '../../../../core/domain/worker-session.ts';
import { sessionSteeringOutcome, pendingQueueWithCurrentHumanVersions, pendingQueueOwnsHumanEntry } from '../../../../core/domain/conversation-queue-controls.ts';
import { useCurrentUser } from '../auth/current-user.tsx';
import { buildConversationTranscript, conversationPendingQueue, conversationRunPhase, conversationUndoTargets, hideRolledBackTurns, nativeDisplayRows } from '../../../../core/domain/conversation-display.ts';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { normalizeWireAgentProvider } from '../../../../core/api/schemas.ts';
import { COMPACT_FAILURES, COMPACT_TEXT, type PlannerQueueWriteOutcome } from '../../../../core/domain/conversation-commands.ts';
import { FOLLOW_INSTALLATION_DEFAULT, isConversationMessage, isOptimisticConversationTurn, isUserConversationTurn, kernelQueuesInput, mergeTranscript, type PendingQueueEntry } from '../../../../core/domain/conversation.ts';
import { MODEL_CHANGE_TEXT, PLANNER_MODEL_FAILURES } from '../../../../core/domain/conversation-models.ts';
import { describeConversation, pendingConversationIds, withRememberedConversation, type ConversationFacts } from '../../../../core/domain/conversation-summary.ts';
import { mergeObservedTurns, patchHistoryTurns, useTranscriptReads, useTranscriptHistory, type History } from './history.ts';
import { presentPendingMessages } from '../../../../core/domain/conversation-outbox.ts';
import { refusalText, writeFailureOf } from '../../../../core/domain/failure-class.ts';
import { PERMISSION_MODE_CHANGE_TEXT, PLANNER_PERMISSION_MODE_FAILURES } from '../../../../core/domain/planner-permission-mode.ts';
import { readErrorText } from '../../../../core/domain/read-failure.ts';
import type { ConversationStopFeedback } from '../../../../core/domain/conversation-stop.ts';
import { conversationHistoryQueryOptions, plannerRunQueryOptions } from '../providers/conversation-queries.ts';
import { modelCatalogQueryOptions } from '../providers/model-queries.ts';
import { usePlannerMutations } from '../providers/planner-mutations.ts';
import { useState } from '../../ui/state/public.ts';
import { useConversationAcceptedTurn, useConversationCommands, useConversationEpoch, useConversationPendingUndo, useConversationQueueWriteOut, useConversationRememberedTurns, useRememberedBoundary, useRememberedConversations } from './public.tsx';
import { NO_TURNS } from './registry-owner.ts';
import { useConversationStop } from './stop.ts';
import { useLiveReplies } from './live-replies.ts';
import { useConversationOutbox } from './outbox.ts';
import type { ConversationRouteIntent, ConversationStore, PlannerConversationScope } from './contracts.ts';

/* A stable identity for "no queue page", so the memo below is not recomputed on
   every render by a fresh array literal. */
const EMPTY_PENDING_QUEUE: readonly PendingQueueEntry[] = Object.freeze([]);

export function useConversationStore(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  scope: PlannerConversationScope | null,
  routeIntent: ConversationRouteIntent,
): ConversationStore {
  const queryClient = useQueryClient();
  const registry = useConversationCommands();
  const currentUser = useCurrentUser();
  const { remember, rememberedTurnsOf } = registry;
  const rememberedConversations = useRememberedConversations();
  const cardId = scope?.cardId ?? '';
  const trackId = scope?.id;
  const provider = scope?.provider;
  const trackTitle = scope?.title;
  const cardTitle = scope?.cardTitle;
  const scopeUpdatedAt = scope?.updatedAt;
  const scopeKind = scope?.kind ?? 'agent';
  const scopeState = scope?.state ?? null;
  const serverRows = routeIntent.rows;
  const rememberOn = routeIntent.rememberOn;
  const ownedCardIds = routeIntent.ownedCardIds;
  const sourceCardId = serverRows.find((row) => row.id === cardId)?.sourceCardId;
  /* Held across renders: the live replies read and re-read this query by its key, and number its reads. */
  const transcriptReads = useTranscriptReads(registry.nextRead);
  const transcriptQuery = useMemo(
    () => transcriptReads.track(conversationHistoryQueryOptions(transport, cardId, unauthorized)),
    [transcriptReads, transport, cardId, unauthorized],
  );
  const history = useTranscriptHistory(transcriptQuery, scope !== null, transcriptReads);
  const { loadEarlier } = history;
  const historyPage = history.data?.latest.page;
  const observedEpoch = useConversationEpoch(cardId);
  const minimumEpoch = Math.max(observedEpoch ?? 0, historyPage?.epoch ?? 0);
  const runQuery = useMemo(
    () => {
      const options = plannerRunQueryOptions(transport, cardId, unauthorized);
      return { ...options, queryFn: (context: Parameters<typeof options.queryFn>[0]) => {
        // Capture the ACK identity at read start; older in-flight reads cannot retire a later ACK.
        const acceptedAtStart = registry.acceptedTurnOf(cardId);
        return options.queryFn(context).then(page => {
          // Fence deferred work before query completion can release a permission/send continuation.
          registry.observeEpoch(cardId, page.session.epoch);
          if (acceptedAtStart !== null && registry.acceptedTurnOf(cardId) === acceptedAtStart
            && conversationStopTurn(page, acceptedAtStart, true) === null)
            registry.rememberAcceptedTurn(cardId, null);
          const observed = mergeObservedTurns(page.turns, page.lastTurn == null ? null : [page.lastTurn],
            page.activeTurn == null ? null : [page.activeTurn]);
          if (observed.length > 0) {
            queryClient.setQueryData<History>(transcriptQuery.queryKey, previous =>
              page.session.epoch < (previous?.latest.page.epoch ?? 0) ? undefined : patchHistoryTurns(previous, observed));
          }
          return page;
        });
      } };
    }, [transport, cardId, unauthorized, registry, queryClient, transcriptQuery.queryKey],
  );
  const run = useQuery({ ...runQuery, enabled: scope !== null,
    select: page => page.session.epoch < minimumEpoch ? undefined : page,
    refetchInterval: query => query.state.data?.state === 'running' || query.state.data?.state === 'stopping' ? 1000 : false });
  const [readFailure, setReadFailure] = useState(() => ({ cardId, error: run.error }));
  const runReadError = run.error ?? (run.isFetching && readFailure.cardId === cardId ? readFailure.error : null);
  if (readFailure.cardId !== cardId || (run.error !== readFailure.error && (run.error !== null || !run.isFetching)))
    setReadFailure({ cardId, error: run.error });
  const capabilities = run.data?.capabilities;
  const activeProvider = (run.data?.session.provider ? normalizeWireAgentProvider(run.data.session.provider) : null) ?? provider;
  const sessionCatalog = useMemo(() => capabilities == null || capabilities.models.length === 0 ? null : sessionModelCatalog(capabilities), [capabilities]);
  /* The catalog rides alongside the run query: the trigger has to render the chosen
       model's name, and `planner-run` gives only its slug. */
  const modelCatalog = useQuery({
    ...modelCatalogQueryOptions(transport, { kind: 'card', cardId, provider: activeProvider ?? 'codex' }, unauthorized), enabled: scope !== null && (capabilities == null || capabilities.models.length === 0),
  });
  // Either read or a recovery ACK can be the first observation of a new epoch.
  const epoch = run.data?.session.epoch ?? minimumEpoch;
  const historyKnown = historyPage !== undefined && (historyPage.epoch ?? epoch) === epoch;
  const pendingUndo = useConversationPendingUndo(cardId);
  const undoInFlight = pendingUndo !== undefined && pendingUndo.resolvedEpoch === undefined;
  const undoObserved = historyKnown && pendingUndo?.resolvedEpoch !== undefined && epoch >= pendingUndo.resolvedEpoch;
  const activeHideThrough = undoObserved ? undefined : pendingUndo?.throughTurnIndex;
  useEffect(() => {
    if (undoObserved) registry.clearPendingUndo(cardId, pendingUndo.resolvedEpoch);
  }, [cardId, registry, pendingUndo, undoObserved]);
  const displayItems = useMemo(() => historyKnown ? history.loadedRows : [], [historyKnown, history.loadedRows]);
  const sessionTurns = useMemo(
    () => mergeObservedTurns(historyKnown ? history.loadedTurns : null, run.data?.turns,
      run.data?.lastTurn == null ? null : [run.data.lastTurn],
      run.data?.activeTurn == null ? null : [run.data.activeTurn]),
    [historyKnown, history.loadedTurns, run.data?.turns, run.data?.lastTurn, run.data?.activeTurn],
  );
  const fallback = !historyKnown && scope !== null ? cardId : null;
  const rememberedSource = useConversationRememberedTurns(fallback);
  const rememberedBoundary = useRememberedBoundary(fallback);
  const rememberedEntries = !historyKnown && (observedEpoch ?? epoch) === epoch ? rememberedSource : null;
  const queueWriteOut = useConversationQueueWriteOut(scope === null ? null : cardId);
  const viewerId = currentUser?.userId ?? null;
  const viewerIsOwner = currentUser?.role === 'owner';
  const historyEntries = useMemo(() => rememberedEntries ?? buildConversationTranscript(displayItems, viewerId, viewerIsOwner),
    [displayItems, rememberedEntries, viewerId, viewerIsOwner]);
  const { items, boundary } = useMemo(() => nativeDisplayRows(displayItems, historyEntries, rememberedBoundary),
    [displayItems, historyEntries, rememberedBoundary]);
  const visibleHistory = useCallback((through?: number) => ({
    entries: hideRolledBackTurns(historyEntries, sessionTurns, through),
    lastTurn: through === undefined ? run.data?.lastTurn ?? null
      : sessionTurns.reduce<ConversationStore['lastTurn']>((last, turn) =>
        turn.supersededByEpoch == null && turn.turnIndex <= through && (last === null || turn.turnIndex > last.turnIndex)
          ? turn : last, null),
  }), [historyEntries, sessionTurns, run.data?.lastTurn]);
  const { entries: visibleEntries, lastTurn: visibleLastTurn } = useMemo(
    () => visibleHistory(activeHideThrough), [visibleHistory, activeHideThrough]);
  // The recovery ACK observes the epoch just before the Undo promise settles.
  const reloadingPrefix = !historyKnown && pendingUndo !== undefined
    && epoch === (pendingUndo.resolvedEpoch ?? pendingUndo.expectedEpoch + 1) ? pendingUndo.prefix : undefined;
  const serverTurns = useMemo(() => visibleEntries.filter(isConversationMessage), [visibleEntries]);
  const servedQueue = useMemo(() => run.data === undefined ? EMPTY_PENDING_QUEUE : conversationPendingQueue(run.data), [run.data]);
  const phase = run.data === undefined ? null : conversationRunPhase(run.data);
  const sessionState = run.data?.state ?? null;
  const readonlyReason = run.data?.readonlyReason ?? null;
  /* The run page owns pending input identity. Replace its persisted rows with
     the display projection below, keeping one bubble while the queue drains. */
  const savedMessageIds = useMemo(() => new Set(displayItems.flatMap(item =>
    item.source.kind === 'human' ? [item.source.message_id] : [])), [displayItems]);
  const [handoff, setHandoff] = useState(() => ({ cardId, source: servedQueue, saved: savedMessageIds, ids: run.data?.queueHandoffIds, rows: servedQueue }));
  let handoffRows = handoff.rows;
  if (handoff.cardId !== cardId || handoff.source !== servedQueue || handoff.saved !== savedMessageIds || handoff.ids !== run.data?.queueHandoffIds) {
    const currentIds = new Set(servedQueue.map(entry => entry.entry_id));
    const handoffIds = new Set(run.data?.queueHandoffIds);
    const waitingForHistory = handoff.cardId === cardId ? handoff.rows.filter(entry =>
      (handoffIds.has(entry.entry_id) || entry.state === 'processing') &&
      !currentIds.has(entry.entry_id) && !savedMessageIds.has(entry.entry_id))
      .map((entry): PendingQueueEntry => handoffIds.has(entry.entry_id) ? { ...entry, state: 'processing' } : entry) : [];
    handoffRows = [...waitingForHistory, ...servedQueue];
    setHandoff({ cardId, source: servedQueue, saved: savedMessageIds, ids: run.data?.queueHandoffIds, rows: handoffRows });
  }
  const currentQueue = useMemo(() => {
    const entries = handoffRows.filter(entry => entry.state === 'unconfirmed' || !savedMessageIds.has(entry.entry_id));
    return pendingQueueWithCurrentHumanVersions(entries, historyEntries.filter(isConversationMessage));
  }, [handoffRows, savedMessageIds, historyEntries]);
  const pendingQueue = currentQueue;
  const pendingQueueIds = useMemo(
    () => new Map(pendingQueue.map((entry) => [entry.entry_id, entry.rev])), [pendingQueue],
  );
  const mutations = usePlannerMutations(transport, cardId, scope === null ? null : scope.id, unauthorized, registry);
  /** What went wrong with an action of the card it names; another card's is never this one's. */
  const [compactPending, setCompactPending] = useState<ReadonlySet<string>>(() => new Set());
  const compactLeases = useRef(new Set<string>());
  const recoveryLeases = useRef(new Set<string>());
  const pendingProviderSwitches = useRef(new Map<string, number>());
  const [recoveryPending, setRecoveryPending] = useState<ReadonlySet<string>>(() => new Set());
  const recoveryHoldsSend = sessionState === 'unknown' || recoveryPending.has(cardId);
  const [actionError, setActionError] = useState<Readonly<{ cardId: string; message: string }> | null>(null);
  /** The card shown now; a model write's answer is that of the card it was made in. */
  const shownCardId = useRef(cardId);
  shownCardId.current = cardId;
  const serverEntries = useMemo(() => {
    if (rememberedEntries !== null) return visibleEntries.filter(entry => !isOptimisticConversationTurn(entry));
    return visibleEntries
      .filter(entry => !pendingQueueOwnsHumanEntry(entry,pendingQueueIds))
      .filter(entry => !isUserConversationTurn(entry) || entry.queueEntryId == null || !pendingQueueIds.has(entry.queueEntryId)
        || (entry.inputSource?.entryRev != null && entry.inputSource.entryRev !== pendingQueueIds.get(entry.queueEntryId)));
  }, [visibleEntries, pendingQueueIds, rememberedEntries]);
  const failRecovery = useCallback((error: unknown) => {
    if (shownCardId.current === cardId) setActionError({ cardId,
      message: error instanceof Error ? error.message : 'Recovery failed. Please try again.' });
  }, [cardId]);
  useEffect(() => {
    setActionError(null);
    // On mount or switch, observe an Undo started by the previous pane.
    void registry.undoWriteOf(cardId)?.catch(failRecovery);
  }, [cardId, registry, failRecovery]);
  /* The running turn's streamed replies: drawn at the tail, never remembered, never counted. */
  const liveReplies = useLiveReplies({
    transport, unauthorized, cardId, epoch, enabled: scope !== null && run.data !== undefined, phase,
    runningTurnId: run.data?.activeTurn?.status === 'running' ? run.data.activeTurn.id : null, nextRead: registry.nextRead,
    transcriptKey: transcriptQuery.queryKey, transcriptReads, items, activity: run.data?.activity?.turnId === run.data?.activeTurn?.id ? run.data?.activity : null,
  });
  const acceptedTurnId = useConversationAcceptedTurn(cardId);
  const startupTurn = run.data?.lastTurn;
  const starting = run.data?.session.status === 'queued' || run.data?.session.status === 'starting'
    || startupTurn?.status === 'queued' || startupTurn?.status === 'starting';
  useEffect(() => {
    if (epoch > 0) registry.observeEpoch(cardId, epoch);
    if (acceptedTurnId !== null && startupTurn?.id === acceptedTurnId &&
      startupTurn.status !== 'queued' && startupTurn.status !== 'starting' && startupTurn.status !== 'running')
      registry.rememberAcceptedTurn(cardId, null);
  }, [acceptedTurnId, cardId, registry, epoch, startupTurn]);
  const stopTurnId = conversationStopTurn(run.data, acceptedTurnId);
  const working = starting || stopTurnId !== null || sessionState === 'running' || sessionState === 'stopping' || sessionState === 'compacting';
  const canStop = !recoveryHoldsSend && readonlyReason === null && working && stopTurnId !== null && sessionState !== 'stopping' && sessionState !== 'compacting';
  const stop = useConversationStop({
    cardId, canStop,
    responseEnded: !starting && acceptedTurnId === null && runReadError === null && run.data !== undefined && (phase === 'idle' || phase === 'turn_completed'),
    historyKnown: historyKnown,
    newestRowId: items.reduce((latest, row) => Math.max(latest, row.id), 0),
    completedRowId: items.reduce<number | null>((latest, row) => !row.outcome
      ? latest : Math.max(latest ?? 0, row.id), null),
    requestStop: () => {
      return stopTurnId == null ? Promise.reject(new NotSentError()) : mutations.interrupt({ turnId: stopTurnId });
    },
  });
  const canQueueWhileRunning = phase === 'turn_running' && working && runReadError === null;
  const steeringTarget = run.data?.activeTurn?.status === 'running' ? run.data.activeTurn.id : null;
  const outbox = useConversationOutbox({
    cardId, send: mutations.send, serverEntries, pendingQueue,
    // Old tail previews can lack a turn ID. Never mask a replacement stream while history catches up.
    liveReplies: pendingUndo?.expectedEpoch === epoch ? NO_TURNS : liveReplies,
    stalled: false, target: run.data == null ? undefined : { epoch: run.data.session.epoch, queue: canQueueWhileRunning }, queuesInput: kernelQueuesInput(phase), queueIfBusy: canQueueWhileRunning,
    pressed: () => { setActionError(null); stop.clearFeedback(); },
  });
  const { view, accountQueueDisplay, unresolved } = outbox;
  const presentation = useMemo(() => presentPendingMessages(view.transcript, pendingQueue, unresolved),
    [view.transcript, pendingQueue, unresolved]);
  const displayTranscript = useMemo(() => reloadingPrefix === undefined ? presentation.transcript
    : mergeTranscript(reloadingPrefix.entries, presentation.transcript), [reloadingPrefix, presentation.transcript]);
  const queueDisplayAccounting = useMemo(() => accountQueueDisplay(presentation.transcript, []),
    [accountQueueDisplay, presentation.transcript]);
  /* What the reader is looking at, and what the tab may remember: a message is the conversation's only once the
     server has answered it, and only until a read shows it in its place. */
  const turns = useMemo(
    () => [...serverTurns, ...view.shown].sort((left, right) => left.atMs - right.atMs), [serverTurns, view.shown],
  );
  const stopping = sessionState === 'stopping';
  const stopFeedback: ConversationStopFeedback | null = phase === 'issuing_interrupt' ? { kind: 'stopping' }
    : stop.feedback?.kind === 'requesting' && !working ? null : stop.feedback;
  const facts = useMemo<ConversationFacts | null>(() => trackId === undefined || activeProvider === undefined ? null : {
    sourceCardId, cardId, trackId, trackTitle, provider: activeProvider, cardTitle: cardTitle ?? null, kind: scopeKind, isLead: scope?.isLead,
    state: scopeState, working, stalled: sessionState === 'unknown', fallbackUpdatedAt: scopeUpdatedAt ?? 0,
  }, [scope?.isLead, sourceCardId, cardId, cardTitle, activeProvider, scopeKind, scopeState, scopeUpdatedAt, trackId, trackTitle, working, sessionState]);
  /** What the reader is looking at: every turn, echoes included. */
  const conversation = useMemo(
    () => facts === null ? null : describeConversation(facts, turns), [facts, turns],
  );
  /**
   * What the tab will still believe once the drawer is gone: confirmed turns only.
   * The registry is a memory kept for the life of the tab, so a fact that is not
   * yet a fact may never enter it.
   */
  const durableConversation = useMemo(
    () => facts === null ? null : describeConversation(facts, serverTurns),
    [serverTurns, facts],
  );
  useEffect(() => {
    if (durableConversation === null || !historyKnown || activeHideThrough !== undefined) return;
    /* Server rows enter the registry only under the Track that supplied them. */
    if (durableConversation.trackId !== rememberOn) return;
    /* What the reads showed; the registry adds this conversation's confirmed sends back from its outbox. */
    remember(durableConversation, serverEntries, boundary ?? null);
  }, [serverEntries, durableConversation, remember, rememberOn, historyKnown, boundary, activeHideThrough]);
  useEffect(() => {
    /* A `'rows'` route remembers every row it lists; `rememberOn` is compared against
         each row so another Track's row cannot write into this scope. */
    for (const row of serverRows) {
      if (row.trackId !== rememberOn) continue;
      /* The open row belongs to the effect above; writing the plain row over it here
               would undo it on every render. */
      if (row.id === conversation?.id || ownedCardIds?.includes(row.id)) continue;
      /* A row arrives with `turns` absent and a nullable `title` on the wire; carrying the
               remembered count keeps confirmed activity from being forgotten on refresh.
               The server owns its nullable title. */
      /* `updatedAt` never goes backwards: the listed row's time does not move when a
               turn is added, but the drawer knows and wrote it here. */
      const known = rememberedConversations.find((candidate) => candidate.id === row.id);
      remember(
        withRememberedConversation(row, known),
        rememberedTurnsOf(row.id),
      );
    }
  }, [conversation?.id, rememberedConversations, rememberedTurnsOf, remember, rememberOn, serverRows, ownedCardIds]);

  /* Server rows own names. The open projection adds local send feedback and activity. */
  const conversations = useMemo(() => conversation === null
    ? serverRows
    : serverRows.map((row) => row.id === conversation.id ? { ...row, ...conversation, archivedAt: row.archivedAt } : row), [conversation, serverRows]);
  const modelId = run.data?.session.model ?? null;
  const reasoningEffort = run.data?.session.reasoningEffort ?? null;
  const hasRun = run.data !== undefined;
  const model = useMemo(() => hasRun ? { model: modelId, reasoning_effort: reasoningEffort } : FOLLOW_INSTALLATION_DEFAULT,
    [hasRun, modelId, reasoningEffort]);
  const contextMeasurement = run.data?.session.contextUsage ?? null;
  const contextUsage = useMemo(() => formatSessionContextUsage(contextMeasurement), [contextMeasurement]);

  /* Held in the registry, so a strip remounted on the way back still sees its conversation's write out (#2068). */
  const deleteQueuedEntry = (entry: PendingQueueEntry) =>
    registry.holdQueueWrite<PlannerQueueWriteOutcome>(cardId, async () => {
      await mutations.removeQueuedSessionMessage(entry.entry_id);
      return { kind: 'done' };
    });
  const steerQueuedEntry = !recoveryHoldsSend && readonlyReason === null && phase === 'turn_running' && runReadError === null
    // The exact turn ID keeps steering safe while the run read refreshes.
    && steeringTarget !== null && run.data?.canSteer === true
    ? (entry: PendingQueueEntry) => registry.holdQueueWrite<PlannerQueueWriteOutcome>(cardId, async () => {
      const result = await mutations.steerQueuedSessionMessage(entry.entry_id, steeringTarget);
      return sessionSteeringOutcome(result.delivery);
    }) : undefined;

  const sessionBlocksComposer = recoveryHoldsSend || readonlyReason !== null || sessionState === 'stopping'
    || sessionState === 'compacting' || history.error !== null || runReadError !== null;
  const sendBlocked = !historyKnown || sessionState === null || sessionBlocksComposer || view.blocked;
  const composerBlocked = sessionBlocksComposer || view.sending || view.failed?.delivery === 'unknown';
  const compacting = compactPending.has(cardId) || phase === 'compacting';
  const configurationDisabled = run.data === undefined || undoInFlight || recoveryHoldsSend
    || (readonlyReason !== null && readonlyReason !== 'waiting_task');
  const undoRun = !undoInFlight && !sendBlocked && !compacting && run.data !== undefined && historyPage?.epoch === run.data.session.epoch
    && historyPage.provider === run.data.session.provider
    && (historyPage.rollbackFloorTurnIndex === undefined || historyPage.rollbackFloorTurnIndex === capabilities?.rollbackFloorTurnIndex)
    && (historyPage.rollbackStartsEmpty === undefined || historyPage.rollbackStartsEmpty === capabilities?.rollbackStartsEmpty)
    ? run.data : undefined;
  const undoTargets = useMemo(() => conversationUndoTargets(undoRun, sessionTurns), [undoRun, sessionTurns]);
  return {
    pendingApprovals: run.data?.pendingInteractions?.flatMap(interaction => interaction.kind === 'approval' && interaction.canRespond && interaction.executionId != null && interaction.options != null
      ? [{ ...interaction, executionId: interaction.executionId, options: interaction.options }] : []) ?? null,
    pendingInteractions: run.data?.pendingInteractions ?? null,
    answerAsk: (askId, answers) => {
      const interaction = run.data?.pendingInteractions?.find(item => item.id === String(askId) && item.kind === 'ask' && item.canRespond);
      if (interaction === undefined) return Promise.reject(new NotSentError());
      return mutations.answerInteraction(interaction.sessionId, askId, answers,
        interaction.questions?.map(question => ({ title: question.question, options: question.options })) ?? []);
    },
    session: run.data?.session ?? null,
    sessionState, readonlyReason,
    lastActivityAtMs: run.data?.lastActivityAtMs ?? null,
    runtimeStatus: run.data?.runtimeStatus ?? null,
    runtimeTasks: run.data?.runtimeTasks ?? null,
    mcpHealth: run.data?.mcpHealth ?? null,
    canReopen: run.data?.canReopen ?? false,
    taskId: run.data?.taskBinding?.task.id ?? null,
    workerPaused: run.data?.workerPaused ?? false,
    lastTurn: reloadingPrefix === undefined ? visibleLastTurn : reloadingPrefix.lastTurn,
    sessionTurns,
    unknownDetail: run.data?.unknownDetail ?? null,
    recovering: undoInFlight || recoveryPending.has(cardId) || run.data?.unknownDetail?.recovering === true,
    dismissActionError: () => { setActionError(null); stop.clearFeedback(); },
    undoTargets,
    recover: (mode, onSuccess) => {
      const detail = run.data?.unknownDetail;
      if (readonlyReason !== null || registry.undoWriteOf(cardId) !== undefined || recoveryLeases.current.has(cardId) || detail?.recovering === true
        || (typeof mode !== 'string' && (!undoRun || compactLeases.current.has(cardId) || mode.expectedEpoch !== undoRun.session.epoch))
        || (mode === 'reconnect' ? sessionState !== 'unknown' || !detail?.canReconnect
          : sessionState !== 'idle' && !(sessionState === 'unknown' && detail?.canResetContext))) return;
      const id = cardId;
      if (typeof mode !== 'string') {
        const target = sessionTurns.find(turn => turn.id === mode.turnId);
        if (target === undefined) return;
        const through = mode.action === 'rollback' ? target.turnIndex : target.turnIndex - 1;
        const prefix = visibleHistory(through);
        registry.invalidateSends(id);
        setActionError(null);
        void registry.holdUndoWrite(id, through, mode.expectedEpoch, mutations.recover(mode), prefix).catch(failRecovery);
        onSuccess?.();
        return;
      }
      if (mode !== 'reconnect') registry.invalidateSends(id);
      recoveryLeases.current.add(id);
      setRecoveryPending(current => new Set([...current, id]));
      setActionError(null);
      void mutations.recover(mode).then(() => onSuccess?.()).catch(failRecovery).finally(() => {
        recoveryLeases.current.delete(id);
        setRecoveryPending(current => new Set([...current].filter(value => value !== id)));
      });
    },
    conversations,
    turns: conversation === null ? NO_TURNS : displayTranscript,
    canQueueWhileRunning,
    pending: pendingConversationIds(conversation, working, view.sending),
    working,
    canStop,
    stopping,
    stopFeedback,
    sending: view.sending,
    sendBlocked, composerBlocked,
    awaitingConversationUpdate: false,
    pendingQueue: presentation.queue,
    pendingSends: presentation.sending,
    queueDisplayAccounting,
    deleteQueuedEntry,
    queueWriteOut,
    steerQueuedEntry,
    historyReady: historyKnown,
    historyLoading: history.isFetching,
    hasEarlier: history.earlier.cursor !== null,
    earlierCursor: history.earlier.cursor,
    loadingEarlier: history.earlier.pending,
    historyError: history.error === null ? null : readErrorText(history.error, 'Unable to load conversation history.'),
    runError: runReadError === null ? null : readErrorText(runReadError, 'Unable to sync conversation state.'),
    runLoading: run.isFetching,
    runReady: run.data !== undefined,
    actionError: actionError?.cardId === cardId ? actionError.message : stopFeedback?.kind === 'failed' ? stopFeedback.message : null,
    failedSend: view.failed,
    retrySend: outbox.retrySend,
    discardFailedSend: outbox.discardFailedSend,
    dismissFailedSend: outbox.dismissFailedSend,
    send: (id, content, attachments, fromComposer, key) => {
      if (sendBlocked) return null;
      return outbox.send(id, content, attachments, fromComposer, key);
    },
    manualCompactSupported: !undoInFlight && sessionState === 'idle' && readonlyReason === null && capabilities?.supportsCompact === true,
    contextUsage,
    attachmentsSupported: run.data?.attachmentsSupported === true,
    compacting,
    compact: () => {
      if (registry.undoWriteOf(cardId) !== undefined || !capabilities?.supportsCompact || sessionState !== 'idle' || readonlyReason !== null || compactLeases.current.has(cardId) || cardId === '') return;
      const compactFor = cardId;
      compactLeases.current.add(compactFor);
      setCompactPending((current) => new Set([...current, compactFor]));
      setActionError(null);
      void mutations.compact().catch((error: unknown) => {
        if (shownCardId.current === compactFor) setActionError({ cardId: compactFor,
          message: refusalText(writeFailureOf(error), COMPACT_FAILURES, COMPACT_TEXT.refused) ?? COMPACT_TEXT.unknown });
      }).finally(() => {
        compactLeases.current.delete(compactFor);
        setCompactPending((current) => {
          const next = new Set(current);
          next.delete(compactFor);
          return next;
        });
      });
    },
    interrupt: stop.interrupt,
    retryHistory: () => { void (history.earlier.failed ? Promise.resolve(history.loadEarlier()) : history.refetch()).catch(() => undefined); },
    retryRun: () => { void run.refetch().catch(() => undefined); },
    loadEarlier,
    /* Before the first answer the conversation is following the default, which is
           what a card with no selection really does. */
    model,
    modelCatalog: sessionCatalog ?? modelCatalog.data ?? null,
    modelDefaultAvailable: true,
    modelChangeDisabled: configurationDisabled,
    setModel: (selection, nextProvider) => {
      if (recoveryHoldsSend || registry.undoWriteOf(cardId) !== undefined) return;
      const setFor = cardId;
      setActionError(null);
      /* Dropped when it settles while another conversation is shown: kept, it would show for one commit on the way back (#2068). */
      const fail = (message: string) => { if (shownCardId.current === setFor) setActionError({ cardId: setFor, message }); };
      const pendingSwitches = pendingProviderSwitches.current.get(setFor) ?? 0;
      const providerChange = nextProvider !== undefined && (nextProvider !== activeProvider || pendingSwitches > 0)
        ? nextProvider : undefined;
      if (providerChange !== undefined) pendingProviderSwitches.current.set(setFor, pendingSwitches + 1);
      const save = mutations.setModel(selection, providerChange);
      void save.catch((error: unknown) => {
        fail(refusalText(writeFailureOf(error), PLANNER_MODEL_FAILURES, MODEL_CHANGE_TEXT.refused) ?? MODEL_CHANGE_TEXT.unknown);
      }).finally(() => {
        if (providerChange === undefined) return;
        const remaining = (pendingProviderSwitches.current.get(setFor) ?? 1) - 1;
        if (remaining <= 0) pendingProviderSwitches.current.delete(setFor);
        else pendingProviderSwitches.current.set(setFor, remaining);
      });
    },
    permissionMode: run.data?.session.permissionMode ?? null,
    permissionOptions: capabilities?.permissionModes.length ? capabilities.permissionModes
      : run.data?.permissionModes?.length ? run.data.permissionModes : null,
    permissionChangeDisabled: configurationDisabled,
    setPermissionMode: async (mode) => {
      if (registry.undoWriteOf(cardId) !== undefined) return;
      const setFor = cardId;
      setActionError(null);
      try { await mutations.setPermissionMode(mode); }
      catch (error: unknown) {
        if (shownCardId.current !== setFor) return;
        setActionError({ cardId: setFor, message: refusalText(writeFailureOf(error), PLANNER_PERMISSION_MODE_FAILURES,
          PERMISSION_MODE_CHANGE_TEXT.refused) ?? PERMISSION_MODE_CHANGE_TEXT.unknown });
      }
    },
  };
}
