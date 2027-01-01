/** One typed read contract over the existing transcript resource. Display identities are not native turns. */

import { DEPLOYMENT_OWNER_USER_ID } from '../api/auth.js';
import type { ConversationCursor, ConversationDisplayItem as WireDisplayItem } from './presentation-types.js';
import { sessionItemsPageDtoSchema, type SessionItemsPageDto, type SessionTurnDto } from '../api/perga-v1.js';
import type { SessionMessageAuthorDto } from '../api/generated/wire.js';
import type { ApiOperation } from '../api/types.js';
import { activityContent } from './conversation-activity-content.js';
import type { ConversationUndo } from './conversation-commands.js';
import { toolActivity, toolCall, toolEntryId, toolResult } from './conversation-tool.js';
import { isDefaultLeadTitle, retireFollowedThoughts,SYSTEM_PRESENTATION_LABELS,systemInputPresentationSchema,type TranscriptEntry, type TranscriptObservation } from './conversation.js';

/** Authored fixtures and canonical human/system metadata use the same renderer contract. */
type AuthoredSource = Exclude<Extract<WireDisplayItem['source'], { kind: 'human' | 'system' | 'removed' }>, { kind: 'system' }>
  | (Extract<WireDisplayItem['source'], { kind: 'system' }> & { statusLabel?: string; quiet?: true; resetsContext?: true; supplemental?: true });
type ToolCall = { kind: 'tool_call'; threadId: string; callId: string | null; atMs: number } & ReturnType<typeof toolCall>;
type ToolResult = { kind: 'tool_result'; callId: string | null; atMs: number } & ReturnType<typeof toolResult>;
export type ConversationDisplayItem = Readonly<{ cursor: ConversationCursor; turnId?: string; source: AuthoredSource
  | { kind: 'entry'; entry: TranscriptEntry; observation?: TranscriptObservation }
  | ToolCall | ToolResult; sequence?: number;
  /** Connected history containing this tool. Absent in the latest range. */
  historyRange?: number;
}>;
export type ConversationPage = Readonly<{
  contract: 'conversation_v1';
  source: 'presentation' | 'historical_raw';
  items: ConversationDisplayItem[];
  next_cursor: ConversationCursor | null;
  turns?: readonly SessionTurnDto[];
  epoch?: number;
  provider?: string;
  rollbackFloorTurnIndex?: number;
  rollbackStartsEmpty?: boolean;
}>;
const TRANSCRIPT_PAGE_LIMIT = 60;

function nativeTranscriptEntryId(threadId: string, itemId: string | null, index: number): string {
  return `native:${encodeURIComponent(JSON.stringify([threadId, itemId]))}:${index}`;
}

function formatPeerAuthorDisplayName(author: SessionMessageAuthorDto, currentTrackId: string): string {
  const title = author.sessionTitle?.trim() || null;
  const label = author.isLead === true && isDefaultLeadTitle(title) ? 'Primary' : title ?? 'Conversation';
  const trackTitle = author.trackTitle?.trim() || author.trackId;
  const source = author.trackId && author.trackId !== currentTrackId ? `Track "${trackTitle}" · ` : '';
  return `From ${source}${label}`;
}

function messageAuthor(payload: SessionItemsPageDto['items'][number]['payload'], trackId: string) {
  if (typeof payload.authorSessionId !== 'string') return { user_id: DEPLOYMENT_OWNER_USER_ID, display_name: 'Owner' };
  const author = {
    sessionId: payload.authorSessionId,
    trackId: typeof payload.authorTrackId === 'string' ? payload.authorTrackId : null,
    sessionTitle: typeof payload.authorSessionTitle === 'string' ? payload.authorSessionTitle : null,
    trackTitle: typeof payload.authorTrackTitle === 'string' ? payload.authorTrackTitle : null,
    isLead: payload.authorIsLead === true,
  };
  return { user_id: author.sessionId, display_name: formatPeerAuthorDisplayName(author, trackId),
    ...(author.trackId ? { session_id: author.sessionId } : {}) };
}

export function sessionItemsPageDtoToConversationPage(
  card: string,
  page: SessionItemsPageDto,
  cursor: ConversationCursor | null,
): ConversationPage {
  const threadId = page.session.nativeThreadId || `epoch-${page.session.epoch}`;
  const windowItems = cursor === null
    ? page.items
    : page.items.filter((item) => item.id < cursor.position);
  const sliced = windowItems.slice(-TRANSCRIPT_PAGE_LIMIT);
  const hasOlder = page.hasMoreBefore === true || windowItems.length > sliced.length;

  const displayItems: ConversationDisplayItem[] = sliced.flatMap((item): ConversationDisplayItem[] => {
    const itemCursor: ConversationCursor = { contract: 'conversation_v1', card_id: card, source: 'presentation', position: item.id };
    const payloadObj = item.payload;
    const itemTurn = item.turnId === null ? {} : { turnId: item.turnId };

    if (item.kind === 'tool_call' || item.kind === 'tool_result') {
      // Pages can split a call from its result. Cache only what each side contributes to the row.
      const callId = typeof payloadObj.callId === 'string' && payloadObj.callId ? payloadObj.callId : null;
      const atMs = item.createdAtMs;
      const sequence = item.kind === 'tool_call' ? payloadObj.sequence : payloadObj.through;
      return [{ cursor: itemCursor, ...itemTurn, ...(typeof sequence === 'number' ? { sequence } : {}),
        source: item.kind === 'tool_call'
          ? { kind: item.kind, callId, atMs, threadId, ...toolCall(typeof payloadObj.name === 'string' ? payloadObj.name : 'tool', payloadObj.args) }
          : { kind: item.kind, callId, atMs, ...toolResult(payloadObj.output, payloadObj.isError === true) } }];
    }

    if (item.kind === 'epoch_boundary') {
      if (payloadObj.reason === 'rollback') return [];
      const compacted = payloadObj.reason === 'compacted' || payloadObj.reason === 'compact';
      const label = compacted ? 'Context compacted' : 'Context reset';
      return [{ cursor: itemCursor, source: {
        kind: 'system', observation_id: `epoch-${item.id}`, presentation: 'system',
        text: `${label} · Epoch ${String(payloadObj.epoch)}`,
        ...(compacted ? { quiet: true, statusLabel: label } : { resetsContext: true }),
        created_at_ms: item.createdAtMs,
      } }];
    }

    const interrupted = item.turnId === null && payloadObj.archived === true
      && payloadObj.status === 'interrupted' && payloadObj.reason === 'session_reset';
    const memoryMode = payloadObj.kind === 'memory_context' || item.kind === 'memory_context' ? payloadObj.mode : null;
    if (memoryMode === 'loaded' || memoryMode === 'refreshed' || memoryMode === 'cleared') {
      const label = `Memory context ${memoryMode}`;
      return [{ cursor: itemCursor, ...itemTurn, source: {
        kind: 'system', observation_id: String(item.id), presentation: 'system', statusLabel: label, quiet: true,
        text: typeof payloadObj.content === 'string' ? payloadObj.content : label, created_at_ms: item.createdAtMs,
      } }];
    }
    if (item.kind === 'system') return [{ cursor: itemCursor, ...itemTurn, source: {
      kind: 'system', observation_id: typeof payloadObj.wakeId === 'string' ? payloadObj.wakeId : String(item.id),
      presentation: 'system', text: typeof payloadObj.content === 'string' ? payloadObj.content
        : typeof payloadObj.message === 'string' ? payloadObj.message : JSON.stringify(item.payload),
      ...(interrupted ? { statusLabel: 'Interrupted · Unsent' }
        : payloadObj.reason === 'max_attempts_exceeded' ? { statusLabel: 'Wake delivery failed · Retry limit reached' } : {}),
      created_at_ms: item.createdAtMs,
    } }];

    if (item.kind === 'user') {
      const content = typeof payloadObj.content === 'string' ? payloadObj.content : '';
      const triggerKind = typeof payloadObj.triggerKind === 'string' ? payloadObj.triggerKind : 'user';
      if (triggerKind === 'wake' || triggerKind === 'scheduler' || triggerKind === 'system') {
        const presentation = systemInputPresentationSchema.safeParse(payloadObj.presentation);
        return [{
          cursor: itemCursor,
          ...itemTurn,
          ...(typeof payloadObj.sequence === 'number' ? { sequence: payloadObj.sequence } : {}),
          source: {
            kind: 'system',
            observation_id: String(item.id),
            presentation: presentation.success ? presentation.data : 'system',
            text: content,
            ...(payloadObj.steered === true ? { supplemental: true } : {}),
            created_at_ms: item.createdAtMs,
          },
        }];
      }
      return [{
        cursor: itemCursor,
        ...itemTurn,
        ...(typeof payloadObj.sequence === 'number' ? { sequence: payloadObj.sequence } : {}),
        source: {
          kind: 'human',
          message_id: typeof payloadObj.inputId === 'string' ? payloadObj.inputId : `msg-${item.id}`,
          ...(payloadObj.requestKey === undefined ? {} : { request_key: payloadObj.requestKey }),
          revision: 1,
          author: messageAuthor(payloadObj, page.session.trackId),
          text: content,
          ...(payloadObj.steered === true ? { supplemental: true } : {}),
          ...(item.messageStatus == null ? {} : { message_status: item.messageStatus }),
          ...(interrupted ? { delivery_error: 'Interrupted · Unsent' }
            : typeof payloadObj.deliveryError === 'string' ? { delivery_error: payloadObj.deliveryError } : {}),
          attachments: payloadObj.attachments ?? [],
          created_at_ms: item.createdAtMs,
        },
      }];
    }

    const context = item.turnId === null ? {} : { nativeTurn: { threadId, turnId: item.turnId } };
    const outcome = item.kind === 'turn_outcome' || item.kind === 'turn_error' || item.kind === 'error';
    const itemId = `${item.kind === 'thinking' ? 'thinking' : 'item'}-${item.id}`;
    const observation = { id: item.id, outcome, itemId, threadId, turnId: item.turnId,
      ...(typeof payloadObj.sequence === 'number' ? { sequence: payloadObj.sequence } : {}),
      kind: item.kind, completed: true };
    const base = { id: nativeTranscriptEntryId(threadId, outcome ? `outcome-${item.id}` : itemId, 0), atMs: item.createdAtMs, ...context };
    let entry: TranscriptEntry;
    if (item.kind === 'assistant_text') {
      const text = typeof payloadObj.text === 'string' ? payloadObj.text : '';
      entry = { ...base, author: 'agent', text };
    } else if (item.kind === 'thinking') {
      const text = typeof payloadObj.text === 'string' ? payloadObj.text : '';
      entry = { ...base, author: 'activity', verb: 'Thought', target: null, state: 'done', durationMs: null,
        detail: null, tool: null, ...activityContent(text) };
    } else if (outcome) {
      const status = typeof payloadObj.status === 'string' ? payloadObj.status : 'failed';
      const error = typeof payloadObj.error === 'string' ? payloadObj.error : typeof payloadObj.errorText === 'string'
        ? payloadObj.errorText : typeof payloadObj.message === 'string' ? payloadObj.message : null;
      entry = { ...base, author: 'turn', turnId: item.turnId ?? `turn-${item.id}`,
        status: status === 'completed' || status === 'interrupted' ? status : 'failed',
        ...(status === 'completed' || status === 'interrupted' || status === 'failed' ? {} : { rawStatus: status }),
        ...(error === null ? {} : { message: error, text: error }), elapsedMs: null };
    } else return [];
    return [{ cursor: itemCursor, source: { kind: 'entry', entry, observation } }];
  });

  const activeTurn = page.activeTurn;
  if (cursor === null && activeTurn != null && (activeTurn.status === 'failed' || activeTurn.status === 'interrupted')
    && !sliced.some(item => (item.kind === 'turn_outcome' || item.kind === 'turn_error' || item.kind === 'error') && item.turnId === activeTurn.id)) {
    const position = (sliced.at(-1)?.id ?? 0) + 1;
    displayItems.push({ cursor: { contract: 'conversation_v1', card_id: card, source: 'presentation', position },
      source: { kind: 'entry', entry: { id: `outcome-turn-${activeTurn.id}`, author: 'turn', turnId: activeTurn.id,
        status: activeTurn.status, elapsedMs: null,
        nativeTurn: { threadId, turnId: activeTurn.id },
        ...(activeTurn.errorText == null ? {} : { message: activeTurn.errorText, text: activeTurn.errorText }),
        atMs: activeTurn.completedAtMs ?? activeTurn.startedAtMs ?? page.session.updatedAtMs } } });
  }
  const oldestPosition = sliced[0]?.id;
  const pageTurns = page.turns != null ? page.turns : page.lastTurn != null ? [page.lastTurn] : undefined;
  return {
    contract: 'conversation_v1',
    source: 'presentation',
    items: displayItems,
    epoch: page.session.epoch, provider: page.session.provider,
    rollbackFloorTurnIndex: page.capabilities?.rollbackFloorTurnIndex,
    rollbackStartsEmpty: page.capabilities?.rollbackStartsEmpty,
    next_cursor: hasOlder && oldestPosition !== undefined
      ? { contract: 'conversation_v1', card_id: card, source: 'presentation', position: oldestPosition } : null,
    ...(pageTurns === undefined ? {} : { turns: pageTurns }),
  };
}

export function conversationItemsOperation(card: string, cursor: ConversationCursor | null): ApiOperation<ConversationPage> {
  const cursorSuffix = cursor === null ? '' : `&beforeId=${cursor.position}`;
  return {
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(card)}/items?afterId=0&limit=60&latest=true${cursorSuffix}`,
    responseSchema: sessionItemsPageDtoSchema.transform(page => sessionItemsPageDtoToConversationPage(card, page, cursor)),
  };
}

export function sessionPreviewOperation(sessionId: string): ApiOperation<SessionItemsPageDto> {
  return {
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/items?afterId=0&limit=12&latest=true`,
    responseSchema: sessionItemsPageDtoSchema,
  };
}

/** Prefer same-turn evidence before assigning late results to the only earlier unresolved call. */
function toolResults(ordered: readonly ConversationDisplayItem[]) {
  const calls = new Map<string, ConversationDisplayItem[]>();
  const results = new Map<number, ToolResult>();
  const late: { prior: ConversationDisplayItem[]; result: ToolResult; historyRange?: number }[] = [];
  function match(candidates: ConversationDisplayItem[], result: ToolResult, historyRange?: number) {
    const open = candidates.filter(call => !results.has(call.cursor.position));
    // A gap can hide a retry even in this turn. All known calls still count toward ambiguity.
    if (open.length === 1 && open[0].historyRange === historyRange) results.set(open[0].cursor.position, result);
  }
  for (const item of ordered) {
    const { source, turnId } = item;
    if (source.kind === 'system' && source.resetsContext) calls.clear();
    if (source.kind !== 'tool_call' && source.kind !== 'tool_result') continue;
    if (source.callId === null) continue;
    const previous = calls.get(source.callId) ?? [];
    if (source.kind === 'tool_call') {
      previous.push(item);
      calls.set(source.callId, previous);
      continue;
    }
    const sameTurn = turnId === undefined ? [] : previous.filter(call => call.turnId === turnId);
    if (sameTurn.length) match(sameTurn, source, item.historyRange);
    else if (previous.length) late.push({ prior: previous.slice(), result: source, historyRange: item.historyRange });
  }
  for (const { prior, result, historyRange } of late) match(prior, result, historyRange);
  return results;
}

function toolEntry(item: ConversationDisplayItem, call: ToolCall, result?: ToolResult): TranscriptEntry {
  const { cursor: { position }, turnId, sequence } = item;
  const { threadId } = call;
  const base = { id: toolEntryId(position), displayPosition: position, atMs: result?.atMs ?? call.atMs,
    ...(turnId === undefined ? {} : { nativeTurn: { threadId, turnId } }),
    observation: { id: position, outcome: false, itemId: call.callId, threadId, turnId, sequence,
      beforeGap: item.historyRange !== undefined, kind: call.kind, completed: result !== undefined, pendingTool: result ? undefined : call } };
  if (result && !result.failed && call.question !== null) return { ...base, author: 'agent', text: call.question, origin: 'ask' };
  return { ...base, ...toolActivity(call, result) };
}

/**
 * A page of late results can advance the saved prefix without adding a visible entry.
 * Keep its latest hidden observation alongside the visible rows, even after the run ends.
 */
export function nativeDisplayRows(items: readonly ConversationDisplayItem[], entries: readonly TranscriptEntry[], remembered?: TranscriptObservation) {
  const rows = new Map<number, TranscriptObservation>();
  let reset = 0;
  for (const { observation } of entries) {
    if (observation?.kind === 'epoch_boundary') {
      rows.clear();
      reset = observation.id;
    } else if (observation) rows.set(observation.id, observation);
  }
  if (remembered && remembered.id > reset) rows.set(remembered.id, remembered);
  let boundary: TranscriptObservation | undefined;
  for (const { source, cursor, turnId, sequence } of items) {
    if (cursor.position <= reset) continue;
    if (source.kind === 'entry' && source.observation) {
      const row = source.observation;
      if (row.sequence !== undefined && !rows.has(row.id)) boundary = row;
      rows.set(row.id, row);
    }
    if (source.kind === 'tool_result' && sequence !== undefined) {
      boundary = { id: cursor.position, outcome: false, turnId, sequence, itemId: null, completed: true };
      rows.set(boundary.id, boundary);
    }
  }
  return { items: [...rows.values()], boundary };
}

export function buildConversationTranscript(
  items: readonly ConversationDisplayItem[], viewerId: string | null, viewerIsOwner = false,
): readonly TranscriptEntry[] {
  const ordered = [...items].sort((a, b) => a.cursor.position - b.cursor.position);
  const results = toolResults(ordered);
  return retireFollowedThoughts(ordered.flatMap((item): TranscriptEntry[] => {
    const { source, cursor, turnId, sequence } = item;
    if (source.kind === 'removed' || source.kind === 'tool_result') return [];
    if (source.kind === 'tool_call') return [toolEntry(item, source, results.get(cursor.position))];
    if (source.kind === 'entry') return source.entry.author === 'agent' && source.entry.text.trim() === '' ? []
      : [{ ...source.entry, displayPosition: cursor.position, observation: source.observation }];
    if (source.kind === 'system') return [{ id: `system:${source.observation_id}`, author: 'system',
      label: source.statusLabel ?? SYSTEM_PRESENTATION_LABELS[source.presentation], text: source.text,
      atMs: source.created_at_ms, displayPosition: cursor.position,
      ...(source.quiet === true ? { quiet: true } : {}),
      ...(source.resetsContext
        ? { observation: { id: cursor.position, kind: 'epoch_boundary', completed: true, itemId: null, outcome: false } }
        : sequence === undefined ? {} : { observation: { id: cursor.position, turnId, sequence, outcome: false, itemId: null, completed: true } }),
      ...(source.supplemental === true ? { supplemental: true } : {}),
      ...(turnId === undefined ? {} : { sessionTurnId: turnId }) }];
    const authorId = source.author.user_id;
    const authoredByViewer = authorId === viewerId || (viewerIsOwner && authorId === DEPLOYMENT_OWNER_USER_ID);
    return [{ id: `human:${source.message_id}`, author: authoredByViewer ? 'you' : 'human',
      human: { userId: source.author.user_id, displayName: source.author.display_name,
        ...(source.author.session_id === undefined ? {} : { sessionId: source.author.session_id }),
        messageId: source.message_id, revision: source.revision },
      ...(turnId === undefined ? {} : { sessionTurnId: turnId }),
      ...(sequence === undefined ? {} : { observation: { id: cursor.position, turnId, sequence, outcome: false, itemId: null, completed: true } }),
      ...(source.request_key === undefined ? {} : { requestKey: source.request_key }),
      text: source.text, attachments: source.attachments, atMs: source.created_at_ms, displayPosition: cursor.position,
      ...(source.supplemental === true ? { supplemental: true } : {}),
      ...(source.message_status === undefined ? {} : { messageStatus: source.message_status }),
      ...(source.delivery_error === undefined ? {} : { deliveryError: source.delivery_error }) }];
  }));
}

/** Current response metadata has no transcript author, item identity or pagination position. */
export type CurrentConversationOutcome = Omit<import('./conversation.js').ConversationTurnOutcome, 'id' | 'author' | 'imported'>;
export type ConversationRun = SessionItemsPageDto;

export function conversationRunOperation(sessionId: string): ApiOperation<ConversationRun> {
  return {
    method: 'GET',
    path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/items?afterId=0&limit=1`,
    responseSchema: sessionItemsPageDtoSchema,
  };
}

export function conversationRunPhase(run: ConversationRun): import('./presentation-types.js').HarnessPhaseTag {
  return run.state === 'running' ? 'turn_running' : run.state === 'stopping' ? 'issuing_interrupt'
    : run.state === 'compacting' ? 'compacting' : 'idle';
}

export function conversationRunningTurn(run: ConversationRun, now: number): import('./conversation.js').PlannerRunningTurn | null {
  const turn = run.activeTurn;
  return turn?.status === 'running'
    ? { turn_id: turn.id, elapsed_ms: Math.max(0, now - (turn.startedAtMs ?? now)) } : null;
}

export function conversationPendingQueue(run: ConversationRun): readonly import('./conversation.js').PendingQueueEntry[] {
  return run.queuedMessages?.map(message => ({ entry_id: message.id, text: message.text,
    rev: 1, queued_at_ms: message.queuedAtMs, state: message.state,
    ...(message.author == null ? {} : { author_label: formatPeerAuthorDisplayName(message.author, run.session.trackId),
      ...(message.author.trackId ? { author_session_id: message.author.sessionId } : {}) }),
    ...(message.attachments == null ? {} : { attachments: message.attachments }) })) ?? [];
}

/** A gap in loaded turn indices cannot prove either the start of the lineage or a previous anchor. */
export function conversationUndoTargets(run: ConversationRun | undefined, turns: readonly SessionTurnDto[]): ReadonlyMap<number, ConversationUndo> {
  const targets = new Map<number, ConversationUndo>();
  if (run?.state !== 'idle' || run.readonlyReason !== null || run.unknownDetail?.recovering
    || run.capabilities?.supportsRollback !== true) return targets;

  const expectedEpoch = run.session.epoch;
  let previous: SessionTurnDto | null | undefined = null;
  const { rollbackFloorTurnIndex: floor, rollbackStartsEmpty: startsEmpty } = run.capabilities;
  const hasNativeThread = typeof run.session.nativeThreadId === 'string' && run.session.nativeThreadId.trim() !== '';
  let nextIndex = floor + 1;
  for (const turn of [...turns].sort((a, b) => a.turnIndex - b.turnIndex)) {
    if (turn.turnIndex <= floor) continue;
    if (turn.turnIndex !== nextIndex) previous = undefined;
    nextIndex = turn.turnIndex + 1;
    if (turn.supersededByEpoch != null) continue;
    const unsuccessful = turn.status === 'failed' || turn.status === 'interrupted';
    if ((turn.status === 'completed' || unsuccessful) && turn.triggerKind === 'user' && turn.userItemId != null) {
      if (previous === null && startsEmpty && ((turn.status === 'completed' && turn.hasForkAnchor === true)
        || (unsuccessful && turn.epoch === expectedEpoch)))
        targets.set(turn.userItemId, { action: 'reset_context', turnId: turn.id, expectedEpoch });
      else if (hasNativeThread && previous?.status === 'completed' && previous.hasForkAnchor === true)
        targets.set(turn.userItemId, { action: 'rollback', turnId: previous.id, expectedEpoch });
    }
    previous = turn;
  }
  return targets;
}

/** Hide superseded turns before grouping so navigation and actions use only visible entries. */
export function hideRolledBackTurns(entries: readonly TranscriptEntry[], turns: readonly SessionTurnDto[] | null | undefined,
  throughTurnIndex?: number): readonly TranscriptEntry[] {
  const hidden = new Set(turns?.filter(turn => turn.supersededByEpoch != null
    || (throughTurnIndex !== undefined && turn.turnIndex > throughTurnIndex)).map(turn => turn.id));
  if (hidden.size === 0) return entries;
  return entries.filter(entry => {
    const turnId = entry.author === 'turn' ? entry.turnId : entry.nativeTurn?.turnId ?? entry.sessionTurnId;
    return turnId == null || !hidden.has(turnId);
  });
}
