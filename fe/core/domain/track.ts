import type { CreateTrackRequest, PatchTrackRequest, OpenTerminalRequest } from '../api/generated/wire.js';
import { type NotifiableSessionWatermark, type TrackOverlayItemDto } from '../api/perga-v1.js';
// Track: the unit of work the product is organised around — wire decode, open or closed,
// and the pure predicates several surfaces must agree on.

import { z } from 'zod';

import type { WorkspaceIsolation } from './presentation-types.js';
import { compiledTemplateManifestDtoSchema, overlaysListDtoSchema, terminalDtoSchema, trackAggregateSnapshotDtoSchema, trackDtoSchema, trackWorkspaceOptionsDtoSchema, type TrackDto, type AgentSessionDto, type AskDto, type TaskDto, type TerminalDto, type TrackAggregateSnapshotDto, type TrackWorkspaceOptionsDto } from '../api/perga-v1.js';
import type { ApiFailure,ApiOperation } from '../api/types.js';
import { imageMessageBody, type MultipartFile } from '../api/multipart.js';
import {
  activityNameBit, activityStateOf, type ActivityItem, type ActivityState, type AttentionKind,
  type CardActivity, type TrackActivitySource, type WorkingKind,
} from './activity.js';
import { visibleAreas,type Area } from './area.js';
import { agentSessionDtoToConversation, conversationDisplayTitle } from './conversation.js';
import { normalizeAskQuestions } from './ask.js';
import {
classifyFailure,NotSentError,refusedText,writeFailureOf,
type FailureTable,
type WriteClass,type WriteFailure,type WriteText
} from './failure-class.js';

export type TrackPreviewKind = NonNullable<TrackOverlayItemDto['previewKind']>;

/** Live activity projection for a track; neutral values mean idle/quiet. */
export type TrackActivity = Readonly<{
  notifiableSessions: readonly NotifiableSessionWatermark[];
  working: boolean;
  agentWorking: boolean;
  flowWorking: boolean;
  flowWaiting: boolean;
  attention: AttentionKind;
  /** Latest finite server timestamp from the overlay/snapshot; used for recent-activity ordering. */
  recentAt: number | null;
  previewText: string | null;
  previewKind: TrackPreviewKind | null;
  /** Open asks requiring user input on this track. */
  attentionItems: readonly ActivityItem[];
  /** Per-session activity verdicts, keyed by session id. Read through `cardActivityOf`. */
  cards: Readonly<Record<string, CardActivity>>;
  activitySources: readonly TrackActivitySource[];
}>;

/* Nested containers are frozen too: `no-module-runtime-state` only credits a fully frozen literal,
 * and a `new Map()` here would be rejected — hence `cards` is a `Record`. */
export const NEUTRAL_ACTIVITY: TrackActivity = Object.freeze({
  notifiableSessions: Object.freeze([]),
  working: false,
  agentWorking: false,
  flowWorking: false,
  flowWaiting: false,
  attention: 'none',
  recentAt: null,
  previewText: null,
  previewKind: null,
  attentionItems: Object.freeze([]),
  cards: Object.freeze({}),
  activitySources: Object.freeze([]),
});

export type Track = Readonly<{
  id: string;
  areaId: string;
  title: string;
  sort: number;
  /** The user's checkout (`workspace.path`). */
  cwd: string;
  /** Where the track's agents run and write: the track worktree when there is one, else `cwd`. */
  agentCwd: string;
  /** Explicit server isolation; never inferred from a worktree path. */
  isolation: WorkspaceIsolation;
  pinnedAt: number | null;
  /** Unix-ms time the track was closed; `null` while it is open. */
  closedAt: number | null;
  createdAt: number;
  updatedAt: number;
  originTrackId?: string;
  /** Historical snapshots may omit presentation metadata; toTrack supplies neutral defaults. */
  templateId?: TrackDto['templateId'];
  templateTitle?: TrackDto['templateTitle'];
  templateInputs?: TrackDto['templateInputs'];
  templateHeaderView?: TrackDto['templateHeaderView'];
}> & TrackActivity;

/** Workspace interpretation belongs to presentation, never to the HTTP carrier. */
export function workspaceForTrack(dto: TrackDto): { isolation: WorkspaceIsolation; agentCwd: string } {
  const spec = typeof dto.workspaceSpec === 'object' && dto.workspaceSpec !== null
    ? dto.workspaceSpec as Record<string, unknown> : {};
  const worktreePath = [spec.mergedCwd, spec.worktreePath, spec.workspacePath]
    .find((path): path is string => typeof path === 'string' && path !== '');
  const isWorktree = dto.workspaceDriver === 'vcs-workspace'
    || dto.workspaceDriver === 'vcs' || dto.workspaceDriver === 'git-worktree'
    || dto.workspaceDriver === 'jj' || dto.workspaceDriver === 'worktree';
  return {
    isolation: isWorktree ? 'worktree' : dto.workspaceDriver === 'direct' || dto.workspaceDriver === 'none' ? 'none' : 'managed',
    agentCwd: isWorktree ? worktreePath ?? dto.cwd : dto.cwd,
  };
}

export function toTrack(wire: TrackDto, activity: TrackActivity = NEUTRAL_ACTIVITY): Track {
  const workspace = workspaceForTrack(wire);
  return {
    id: wire.id,
    areaId: wire.areaId,
    title: wire.title,
    sort: wire.sortOrder,
    cwd: wire.cwd,
    agentCwd: workspace.agentCwd,
    isolation: workspace.isolation,
    pinnedAt: wire.pinnedAtMs ?? null,
    closedAt: wire.closedAtMs ?? null,
    createdAt: wire.createdAtMs,
    updatedAt: wire.updatedAtMs,
    originTrackId: wire.originTrackId ?? undefined,
    templateId: wire.templateId ?? null,
    templateTitle: wire.templateTitle ?? null,
    templateInputs: wire.templateInputs ?? {},
    templateHeaderView: wire.templateHeaderView ?? null,
    ...activity,
  };
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

const WORKING_SESSION_STATUSES: readonly string[] = Object.freeze(['queued', 'running', 'stopping', 'compacting']);

function isWorkingSessionStatus(status: string): boolean {
  return WORKING_SESSION_STATUSES.includes(status.toLowerCase());
}

/** Shared rule for both Track-level and per-session red indicators. */
function isSessionBlockingTrack(session: AgentSessionDto, tasks: readonly TaskDto[]): boolean {
  if (session.status !== 'unknown') return false;
  const owner = tasks.find(task => task.sessionId === session.id);
  return owner === undefined || owner.status === 'running' || owner.status === 'verifying';
}

/** Direct projection of one `/api/v1/overlays` item into `TrackActivity`. */
export function trackActivityFromOverlay(item: TrackOverlayItemDto): TrackActivity {
  const attention: AttentionKind = item.hasBlockedSession || item.workspaceFailed
    ? 'failed'
    : item.openAskCount + item.pendingApprovalCount > 0
      ? 'input'
      : 'none';
  return {
    notifiableSessions: item.notifiableSessions,
    working: item.isWorking,
    agentWorking: item.isAgentWorking,
    flowWorking: item.isFlowWorking,
    flowWaiting: item.isFlowWaiting,
    attention,
    recentAt: finiteOrNull(item.updatedAtMs),
    previewText: item.previewText,
    previewKind: item.previewKind,
    attentionItems: Object.freeze([]),
    cards: Object.freeze({}),
    activitySources: Object.freeze([]),
  };
}

/** Bulk projection of `/api/v1/overlays` items keyed by track id. */
export function trackActivitiesFromOverlays(items: readonly TrackOverlayItemDto[]): ReadonlyMap<string, TrackActivity> {
  return new Map(items.map(item => [item.trackId, trackActivityFromOverlay(item)] as const));
}

/** Effective recency for a track row. Malformed fixtures fail closed onto the remaining finite evidence. */
export function trackRecentAt(track: Track): number {
  const rowTime = finiteOrNull(track.updatedAt) ?? finiteOrNull(track.createdAt) ?? 0;
  const overlayTime = track.recentAt === null ? null : finiteOrNull(track.recentAt);
  return overlayTime === null ? rowTime : Math.max(rowTime, overlayTime);
}

function bytewiseCompare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Area-only display order. The source array and its Track objects remain untouched. */
export function sortAreaTracksByRecent(tracks: readonly Track[]): Track[] {
  return [...tracks].sort((left, right) => {
    const recency = trackRecentAt(right) - trackRecentAt(left);
    if (recency !== 0) return recency;
    const leftSort = Number.isFinite(left.sort) ? left.sort : Number.POSITIVE_INFINITY;
    const rightSort = Number.isFinite(right.sort) ? right.sort : Number.POSITIVE_INFINITY;
    return leftSort - rightSort || bytewiseCompare(left.id, right.id);
  });
}

/** Stable partition: personal Area pins precede the owner's existing recency order. */
export function areaPinnedTracks(tracks: readonly Track[], isPinned: (track: Track) => boolean): Track[] {
  return [...tracks.filter(isPinned), ...tracks.filter((track) => !isPinned(track))];
}

/**
 * The desktop rail's Area rows before the limit: an open track, a closed one that is unread or
 * open in the view, and every track when the Area shows closed ones. Order is kept. It runs
 * before `limitAreaTracks`, so `Show N more` never counts a hidden closed track.
 */
export function railAreaTracks(
  sorted: readonly Track[],
  activeTrackId: string | null,
  isUnread: (track: Track) => boolean,
  showClosed: boolean,
): Track[] {
  if (showClosed) return [...sorted];
  return sorted.filter((track) => !isClosed(track) || isUnread(track) || track.id === activeTrackId);
}

/** How many of an expanded Area's most recent Tracks the desktop rail shows before `Show N more`. */
export const AREA_TRACK_LIMIT = 5;

export type LimitedAreaTracks = Readonly<{ rows: readonly Track[]; hiddenCount: number }>;

/**
 * The collapsed projection of an Area's already-sorted, already-visible Tracks:
 * the first `limit`, the open Track, and Tracks that are working or need attention.
 * Retained rows keep their original positions relative to one another.
 */
export function limitAreaTracks(
  sorted: readonly Track[],
  limit: number,
  activeTrackId: string | null,
): LimitedAreaTracks {
  const rows = sorted.filter((track, index) => index < limit || track.id === activeTrackId || track.attention !== 'none' || track.working);
  return { rows, hiddenCount: sorted.length - rows.length };
}

/**
 * Matches the kernel's `str::trim().is_empty()`: Rust whitespace is Unicode `White_Space`, which
 * JS `trim()` is not (`U+0085`). Answers only "is this blank" — the value itself is never trimmed.
 */
export function isBlankForKernel(text: string): boolean {
  return /^\p{White_Space}*$/u.test(text);
}

export type NewTrackBody = Readonly<CreateTrackRequest>;

/** A selectable compiled Host template, projected for the new Track form. */
export type TrackTemplate = Readonly<{
  id: string; title: string; description: string | null;
  availability: Readonly<{ status: 'ready' }>;
  input_schema?: unknown;
  tasks: readonly Readonly<{ key: string; goal: string }>[];
}>;

export function trackTemplatesOperation(): ApiOperation<TrackTemplate[]> {
  return { method: 'GET', path: '/api/v1/templates',
    responseSchema: z.array(compiledTemplateManifestDtoSchema).transform(manifests => manifests.map(manifest => ({
      id: manifest.id, title: manifest.title, description: manifest.description, availability: { status: 'ready' as const },
      ...(manifest.inputsSchema != null && (typeof manifest.inputsSchema !== 'object' || Array.isArray(manifest.inputsSchema) || Object.keys(manifest.inputsSchema).length > 0)
        ? { input_schema: manifest.inputsSchema } : {}), tasks: [],
    }))),
  };
}

/**
 * A keyed create's failure classes: also `stuck`, a create the kernel stopped part way and never drives again
 * (`operation_stuck`, #2175). What it made may exist, and a retry under its key only replays the same answer, so it is
 * final for the key like a refusal; its sentence sends the reader to look before making another.
 */
export type KeyedCreateClass = WriteFailure | 'stuck';

/** A keyed create's fixed sentences: a refusal without a reason, an unknown outcome, and a create that stopped part way. */
export type KeyedCreateText = WriteText & Readonly<{ stuck: string }>;

/**
 * One failed keyed create as its table reads it, with its sentence: a write that was not sent is `refused`; a refusal
 * says the server's reason (or `text.refused`), and `unknown` and `stuck` their fixed sentence. No transport text shows.
 */
export function readKeyedCreateFailure(
  error: unknown, table: FailureTable<KeyedCreateClass>, text: KeyedCreateText,
): Readonly<{ is: KeyedCreateClass; text: string }> {
  const failure = writeFailureOf(error);
  const is = failure instanceof NotSentError ? 'refused' : classifyFailure(failure, table);
  return { is, text: is === 'refused' ? refusedText(failure, text.refused) : text[is] };
}

export type TrackPatchBody = Readonly<Pick<PatchTrackRequest, 'title' | 'closed' | 'pinned' | 'sortOrder'>>;

function askDtoToActivityItem(ask: AskDto): ActivityItem {
  const questions = normalizeAskQuestions(ask.questions);
  return {
    source: 'ask',
    key: `ask:${ask.id}`,
    text: questions.map((question) => question.title).join('\n') || 'Question waiting for your answer',
    atMs: ask.createdAtMs,
    askId: ask.id,
    questions: [...questions],
    delivery: ask.delivery,
  };
}

function countsBySession(ids: Iterable<string>): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

/** FlowConstants.IsFlowTask also accepts the original block ID on an archived generation. */
function isFlowNode(task: TaskDto): boolean {
  const archived = task.archivedAtMs != null && task.taskKey === `@archived:${task.id}` && task.blockId.startsWith('flow:');
  const context = task.context;
  return (archived || task.blockId === `flow:${task.taskKey}`)
    && typeof context === 'object' && context !== null && 'flowNode' in context && context.flowNode === true;
}

/** TaskDto has no ownsSession field. Mirror Kernel TaskSessionOwnership for active bindings. */
function ownsActiveSession(task: TaskDto): boolean {
  if (task.sessionId == null || !(task.status === 'pending' || task.status === 'running' || task.status === 'verifying')) return false;
  if (!isFlowNode(task)) return true;
  const context = task.context;
  const reused = typeof context === 'object' && context !== null && 'reuseSession' in context && context.reuseSession === true;
  return task.kind !== 'flow_wake' && !reused;
}

function taskActivityKind(task: TaskDto): 'task_running' | 'task_waiting' | undefined {
  if (task.kind.toLowerCase() === 'flow_watch') return task.status === 'running' ? 'task_waiting' : undefined;
  return task.status === 'running' || task.status === 'verifying' ? 'task_running' : undefined;
}

function snapshotActivitySources(
  snapshot: TrackAggregateSnapshotDto, sessions: readonly AgentSessionDto[], openAsks: readonly AskDto[],
): TrackActivitySource[] {
  const sources: TrackActivitySource[] = [];
  const byId = new Map(snapshot.sessions.map(session => [session.id, session]));
  const workerIds = new Set(snapshot.tasks.map(task => task.sessionId));
  const leadSessionId = snapshot.track.leadSessionId ?? snapshot.sessions.find(session => session.isLead)?.id;
  const labelOf = (session: AgentSessionDto | undefined, fallback: string) => {
    if (session === undefined) return fallback;
    return session.title?.trim()
      ? conversationDisplayTitle(agentSessionDtoToConversation(session), trackDisplayTitle(snapshot.track.title))
      : session.isLead ? 'Primary' : workerIds.has(session.id) ? 'Worker' : 'Conversation';
  };

  if (snapshot.workspacePreparation === 'failed' || snapshot.workspacePreparation === 'unknown') {
    sources.push({ id: 'workspace', state: 'failed', kind: 'workspace_failed', label: 'Workspace',
      reason: 'Workspace setup failed', target: { kind: 'workspace' } });
  }
  for (const session of sessions) {
    if (!isSessionBlockingTrack(session, snapshot.tasks)) continue;
    sources.push({ id: `session:${session.id}`, state: 'failed', kind: 'session_blocked',
      label: labelOf(session, 'Conversation'), reason: 'Status unknown',
      target: { kind: 'conversation', sessionId: session.id } });
  }
  for (const [sessionId, count] of countsBySession((snapshot.pendingApprovals ?? []).map(approval => approval.sessionId))) {
    const session = byId.get(sessionId);
    sources.push({ id: `approval:${sessionId}`, state: 'attention', kind: 'approval',
      label: labelOf(session, 'Conversation'), reason: count > 1 ? `${count} approvals waiting` : 'Waiting for approval',
      target: { kind: 'conversation', sessionId, archived: session?.archivedAtMs != null } });
  }
  const askOwners = openAsks.flatMap(ask => {
    const id = ask.sessionId ?? leadSessionId;
    return id === undefined ? [] : [id];
  });
  for (const [sessionId, count] of countsBySession(askOwners)) {
    const session = byId.get(sessionId);
    sources.push({ id: `ask:${sessionId}`, state: 'attention', kind: 'ask',
      label: labelOf(session, 'Primary'), reason: count > 1 ? `${count} open questions` : 'Waiting for answer',
      target: { kind: 'conversation', sessionId, archived: session?.archivedAtMs != null } });
  }
  const covered = new Set(sources.flatMap(({ target }) => target.kind === 'conversation' ? [target.sessionId] : []));
  for (const session of sessions) {
    if (covered.has(session.id) || !isWorkingSessionStatus(session.status)) continue;
    sources.push({ id: `session:${session.id}`, state: 'working', kind: 'session_working',
      label: labelOf(session, 'Conversation'),
      reason: session.status === 'compacting' ? 'Compacting' : session.status === 'stopping' ? 'Stopping' : 'Running',
      target: { kind: 'conversation', sessionId: session.id } });
    covered.add(session.id);
  }
  for (const task of snapshot.tasks) {
    const kind = taskActivityKind(task);
    if (kind === undefined) continue;
    // A Flow node has its own report destination even when its Worker appears in Conversations.
    const hasConversation = task.sessionId != null && covered.has(task.sessionId);
    if (hasConversation && !isFlowNode(task)) continue;
    const context = task.context;
    const title = typeof context === 'object' && context !== null && 'title' in context && typeof context.title === 'string'
      ? context.title : null;
    sources.push({ id: `task:${task.id}`, state: 'working', kind,
      label: title || task.taskKey, reason: kind === 'task_waiting' ? 'Watching' : task.status === 'verifying' ? 'Verifying' : 'Running task',
      target: { kind: 'task', taskId: task.id, blockId: task.blockId, sessionId: hasConversation ? null : task.sessionId ?? null } });
  }
  if (snapshot.workspacePreparation === 'pending') {
    sources.push({ id: 'workspace', state: 'working', kind: 'workspace_pending', label: 'Workspace',
      reason: 'Preparing workspace', target: { kind: 'workspace' } });
  }
  // Switcher triggers follow source order. Passive watches trail every executing source.
  return sources.sort((a, b) => Number(a.kind === 'task_waiting') - Number(b.kind === 'task_waiting'));
}

/** Direct activity projection from a Track aggregate snapshot. */
export function trackActivityFromSnapshot(snapshot: TrackAggregateSnapshotDto): TrackActivity {
  const openAsks = snapshot.openAsks.filter(ask => ask.status === 'open');
  const closed = snapshot.track.closedAtMs != null;
  const sessions = snapshot.sessions.filter(session => session.archivedAtMs == null);
  const activitySources = closed ? [] : snapshotActivitySources(snapshot, sessions, openAsks);
  const activeIds = new Set(sessions.map(session => session.id));
  const cards: Record<string, CardActivity> = {};
  for (const { target, state } of activitySources) {
    if (target.kind === 'conversation' && activeIds.has(target.sessionId)) {
      cards[target.sessionId] ??= state === 'attention' ? 'input' : state;
    }
  }
  // Approvals can mask a running session in the locator. Read liveness independently.
  const owned = new Set(snapshot.tasks.filter(ownsActiveSession).map(task => task.sessionId));
  const running = sessions.filter(session => isWorkingSessionStatus(session.status));
  const agentWorking = !closed && running.some(session => !owned.has(session.id));
  const flowWorking = !closed && (snapshot.workspacePreparation === 'pending'
    || running.some(session => owned.has(session.id))
    || snapshot.tasks.some(task => taskActivityKind(task) === 'task_running'));
  const flowWaiting = !closed && snapshot.tasks.some(task => taskActivityKind(task) === 'task_waiting');
  const topState = activitySources[0]?.state;
  return {
    notifiableSessions: sessions
      .filter((s): s is AgentSessionDto & { lastNotifiableTurnAtMs: number } => !snapshot.tasks.some(task => task.sessionId === s.id) && s.lastNotifiableTurnAtMs != null)
      .map(s => ({ sessionId: s.id, lastNotifiableTurnAtMs: s.lastNotifiableTurnAtMs })),
    working: agentWorking || flowWorking,
    agentWorking,
    flowWorking,
    flowWaiting,
    attention: topState === 'failed' ? 'failed' : topState === 'attention' ? 'input' : 'none',
    activitySources,
    recentAt: finiteOrNull(snapshot.track.updatedAtMs),
    previewText: null,
    previewKind: null,
    attentionItems: closed ? Object.freeze([]) : openAsks.map(askDtoToActivityItem),
    cards,
  };
}

export function tracksInAreaOperation(areaId: string, includeClosed = true): ApiOperation<TrackDto[]> {
  return {
    method: 'GET',
    path: `/api/v1/areas/${encodeURIComponent(areaId)}/tracks?includeClosed=${includeClosed ? 'true' : 'false'}`,
    responseSchema: z.array(trackDtoSchema),
  };
}

export function trackDetailOperation(trackId: string): ApiOperation<TrackAggregateSnapshotDto> {
  return {
    method: 'GET',
    path: `/api/v1/tracks/${encodeURIComponent(trackId)}`,
    responseSchema: trackAggregateSnapshotDtoSchema,
  };
}

export function retryTrackWorkspaceOperation(trackId: string): ApiOperation<unknown> {
  return {
    method: 'POST',
    path: `/api/v1/tracks/${encodeURIComponent(trackId)}/workspace/retry`,
    responseSchema: z.unknown(),
  };
}

export type TrackWorkspaceOptions = TrackWorkspaceOptionsDto;

/** The create form and its file preview must use the same workspace option. */
export function selectTrackWorkspaceOption(
  options: TrackWorkspaceOptions | null | undefined, cwd: string, choice?: Readonly<{ id: string; cwd: string }> | null,
): string | undefined {
  if (choice == null) return options?.defaultId ?? undefined;
  return choice.cwd === cwd ? options?.options.find(option => option.id === choice.id)?.id : undefined;
}

export function trackWorkspaceOptionsOperation(
  areaId: string,
  cwd?: string,
  templateId?: string,
  targetId?: string,
): ApiOperation<TrackWorkspaceOptions> {
  const query = [
    ...(cwd === undefined ? [] : [`cwd=${encodeURIComponent(cwd)}`]),
    ...(templateId ? [`templateId=${encodeURIComponent(templateId)}`] : []),
    ...(targetId ? [`targetId=${encodeURIComponent(targetId)}`] : []),
  ].join('&');
  return {
    method: 'GET',
    path: `/api/v1/areas/${encodeURIComponent(areaId)}/workspace-options${query === '' ? '' : `?${query}`}`,
    responseSchema: trackWorkspaceOptionsDtoSchema,
  };
}

/**
 * `POST /api/v1/tracks`, keyed per draft on every create.
 */
export function createTrackOperation(body: NewTrackBody, idempotencyKey: string, attachments: readonly MultipartFile[] = []): ApiOperation<TrackAggregateSnapshotDto> {
  const payload = Object.fromEntries(Object.entries({
    areaId: body.areaId, title: body.title, cwd: body.cwd, provider: body.provider,
    model: body.model, reasoningEffort: body.reasoningEffort, permissionMode: body.permissionMode,
    workspaceDriver: body.workspaceDriver, workspaceOptionId: body.workspaceOptionId,
    executionTargetId: body.executionTargetId, baseRevision: body.baseRevision,
    templateId: body.templateId, templateInputs: body.templateInputs,
    enabledPlugins: body.enabledPlugins, sortOrder: body.sortOrder, prompt: body.prompt,
  } satisfies CreateTrackRequest).filter(([, value]) => value !== undefined));
  return {
    method: 'POST',
    path: '/api/v1/tracks',
    body: imageMessageBody(payload, attachments),
    headers: { 'Idempotency-Key': idempotencyKey },
    responseSchema: trackAggregateSnapshotDtoSchema,
  };
}

/**
 * What one failed `POST /api/v1/tracks` means for its draft and key.
 * - `exhausted`: the key can never mint again (spent, its track deleted, or refused as invalid);
 *   nothing was minted under it for this request, so only a fresh key goes anywhere.
 * - `key-reused`: the key is bound to another create (or one the server can no longer compare), so
 *   no retry under it can succeed; a new track is an explicit choice, never automatic. Final.
 * - `rejected`: refused before anything was minted; the key is unspent.
 * - `unconfirmed`: the create may have committed (a lost answer, a 5xx, a timeout, a concurrent
 *   create under the same key), so the key and the original request are kept for a retry.
 */
export type TrackCreateFailure = 'exhausted' | 'key-reused' | 'rejected' | 'unconfirmed';

/** First match wins: the codes, then 408/409 (which may follow a commit), then the other 4xx. */
export const TRACK_CREATE_FAILURES: FailureTable<TrackCreateFailure> = Object.freeze({
  rules: Object.freeze([
    Object.freeze({ code: 'idempotency_key_exhausted', is: 'exhausted' as const }),
    Object.freeze({ code: 'idempotency_key_invalid', is: 'exhausted' as const }),
    Object.freeze({ code: 'idempotency_key_reused', is: 'key-reused' as const }),
    Object.freeze({ status: Object.freeze([409]), code: 'precondition_failed', is: 'rejected' as const }),
    Object.freeze({ status: Object.freeze([408, 409]), is: 'unconfirmed' as const }),
    Object.freeze({ status: Object.freeze({ from: 400, to: 499 }), is: 'rejected' as const }),
  ]),
  unauthorized: 'unconfirmed',
  otherwise: 'unconfirmed',
});

/** A refused create, and one whose outcome is unknown: the request and its key are kept, so a retry cannot mint a second track. */
export const TRACK_CREATE_TEXT: WriteText = Object.freeze({
  refused: 'The track was not created.', unknown: 'The track creation is unconfirmed. Try again to check the same track.',
});

/** The server identifies this post-commit conflict with a stable code. Keep the original create for retry. */
export function trackCreateWorkspaceError(failure: ApiFailure | null): string | null {
  if (failure?.kind !== 'http' || failure.status !== 409 || failure.code !== 'attached_repo_diverged') return null;
  return 'The attached repository’s Git branch has diverged from its upstream. The Track was saved, '
    + 'but its working directory could not be created. Reconcile the branch and try again here.';
}

export function updateTrackOperation(trackId: string, body: TrackPatchBody): ApiOperation<TrackDto> {
  return {
    method: 'PATCH',
    path: `/api/v1/tracks/${encodeURIComponent(trackId)}`,
    body: Object.fromEntries(Object.entries({ title: body.title, closed: body.closed, pinned: body.pinned, sortOrder: body.sortOrder } satisfies PatchTrackRequest).filter(([, value]) => value !== undefined)),
    responseSchema: trackDtoSchema,
  };
}

/**
 * What a failed `PATCH /api/v1/tracks/{id}` (rename, pin, close, reopen) says. It sets a value, so a retry is safe: 400, 403,
 * 404, 409 (a child track reopened under a closed parent), 413 and 422 are answered before anything is stored; anything
 * else may have stored it.
 */
export const TRACK_PATCH_FAILURES: FailureTable<WriteClass> = Object.freeze({
  rules: Object.freeze([Object.freeze({ status: Object.freeze([400, 403, 404, 409, 413, 422]), is: 'refused' as const })]),
  unauthorized: 'refused',
  otherwise: 'unknown',
});

export const TRACK_PATCH_TEXT = Object.freeze({
  rename: Object.freeze({ refused: 'The track was not renamed.', unknown: 'The rename is unconfirmed.' }),
  pin: Object.freeze({ refused: 'The pin was not changed.', unknown: 'The pin change is unconfirmed.' }),
  close: Object.freeze({ refused: 'The track was not closed.', unknown: 'Closing the track is unconfirmed.' }),
  reopen: Object.freeze({ refused: 'The track was not reopened.', unknown: 'Reopening the track is unconfirmed.' }),
}) satisfies Readonly<Record<string, WriteText>>;

export function deleteTrackOperation(trackId: string): ApiOperation<undefined> {
  return { method: 'DELETE', path: `/api/v1/tracks/${encodeURIComponent(trackId)}`, responseSchema: z.undefined() };
}

export type NewTerminalBody = Readonly<Omit<OpenTerminalRequest, 'idempotencyKey'>>;

export function listTrackTerminalsOperation(trackId: string): ApiOperation<TerminalDto[]> {
  return { method: 'GET', path: `/api/v1/tracks/${encodeURIComponent(trackId)}/terminals`, responseSchema: z.array(terminalDtoSchema) };
}

/** One held intent uses the same body and key across retries. */
export function createTerminalOperation(trackId: string, body: NewTerminalBody, idempotencyKey: string): ApiOperation<TerminalDto> {
  return { method: 'POST', path: `/api/v1/tracks/${encodeURIComponent(trackId)}/terminals`,
    body: Object.fromEntries(Object.entries({ title: body.title, cwd: body.cwd, program: body.program, args: body.args, env: body.env, cols: body.cols, rows: body.rows, idempotencyKey } satisfies OpenTerminalRequest).filter(([, value]) => value !== undefined)), headers: { 'Idempotency-Key': idempotencyKey }, responseSchema: terminalDtoSchema };
}

export function deleteTerminalOperation(trackId: string, termId: string): ApiOperation<undefined> {
  return {
    method: 'DELETE',
    path: `/api/v1/tracks/${encodeURIComponent(trackId)}/terminals/${encodeURIComponent(termId)}`,
    responseSchema: z.undefined(),
  };
}

/**
 * What a failed terminal create says: 400, 403, 404 and 422 refuse the body, or the track before anything is
 * made; a key bound to another body (`idempotency_key_reused`) can never make this one; `conflict` is only a create the
 * kernel refused before its transaction committed (a Pending-phase failure, which a retry under the key replays);
 * `operation_failed` is a create that failed for good, which a retry under the key replays too; and `operation_stuck` is
 * a create that stopped part way, whose terminal may exist but whose key only replays that. All are final, so the next
 * intent mints a new key. Anything else may have made the terminal: the key is kept for Try again.
 */
export const TERMINAL_CREATE_FAILURES: FailureTable<KeyedCreateClass> = Object.freeze({
  rules: Object.freeze([
    Object.freeze({ code: 'idempotency_key_reused', is: 'refused' as const }),
    Object.freeze({ code: 'operation_failed', is: 'refused' as const }),
    Object.freeze({ code: 'operation_stuck', is: 'stuck' as const }),
    Object.freeze({ status: Object.freeze([409]), code: 'conflict', is: 'refused' as const }),
    Object.freeze({ status: Object.freeze([400, 403, 404, 422]), is: 'refused' as const }),
  ]),
  unauthorized: 'refused',
  otherwise: 'unknown',
});

export const TERMINAL_CREATE_TEXT: KeyedCreateText = Object.freeze({
  refused: 'The terminal was not created.',
  unknown: 'Creating the terminal is unconfirmed.',
  stuck: 'Creating the terminal stopped part way, so the terminal may exist. Check the track before creating another.',
});

export function trackOverlaysOperation(): ApiOperation<TrackOverlayItemDto[]> {
  return {
    method: 'GET',
    path: '/api/v1/overlays?entity_kind=track&includeClosed=true',
    responseSchema: overlaysListDtoSchema.transform((dto) => dto.tracks),
  };
}

/* The three activity predicates read only the kernel's `activity` overlay — no track-state OR — so they cannot disagree with it. */

/** The kernel says something dispatched is still running. */
export function isWorking(track: Pick<Track, 'working'>): boolean {
  return track.working;
}

/** The kernel says a person has to give input somewhere on this track. */
export function needsUserAttention(track: Track): boolean {
  return track.attention === 'input';
}

/** The kernel says something on this track is broken and needs repair. */
export function hasFailed(track: Track): boolean {
  return track.attention === 'failed';
}

/** The one indicator state for a track on every surface; `unread` is the reader's receipt, the rest is the overlay's. */
export function trackActivityState(track: Pick<Track, 'working' | 'attention'>, unread: boolean): ActivityState {
  return activityStateOf({ working: isWorking(track), attention: track.attention, unread });
}

type WorkingFlags = Pick<Track, 'agentWorking' | 'flowWorking' | 'flowWaiting'>;

export function trackWorkingKind(track: WorkingFlags): WorkingKind | undefined {
  if (track.agentWorking) return 'agent';
  if (track.flowWorking) return 'flow';
  return track.flowWaiting ? 'watch' : undefined;
}

export type TrackIndicator = Readonly<{
  listActivity: ActivityState;
  indicatorState: ActivityState;
  workingKind?: WorkingKind;
  accessibleBit: string;
}>;

/** A watch shares the working glyph slot but never promotes quiet ink or displaces unread. */
export function trackIndicatorOf(
  track: WorkingFlags & Pick<Track, 'working' | 'attention'>, unread: boolean,
): TrackIndicator {
  const listActivity = trackActivityState(track, unread);
  const indicatorState = listActivity === 'quiet' && track.flowWaiting ? 'working' : listActivity;
  const workingKind = indicatorState === 'working' ? trackWorkingKind(track) ?? 'agent' : undefined;
  const accessibleBit = workingKind === 'agent' && track.flowWorking
    ? 'agent and flow running' : activityNameBit(indicatorState, workingKind);
  return { listActivity, indicatorState, workingKind, accessibleBit };
}

/** Fold the independent facts first so a collapsed group follows exactly the row precedence. */
export function groupTrackIndicator(tracks: readonly Track[], isUnread: (track: Track) => boolean): TrackIndicator {
  return trackIndicatorOf({
    attention: tracks.some(hasFailed) ? 'failed' : tracks.some(needsUserAttention) ? 'input' : 'none',
    working: tracks.some(isWorking),
    agentWorking: tracks.some(track => track.agentWorking),
    flowWorking: tracks.some(track => track.flowWorking),
    flowWaiting: tracks.some(track => track.flowWaiting),
  }, tracks.some(isUnread));
}

/** A closed track schedules no new work; only the user reopens it. */
export function isClosed(track: Pick<Track, 'closedAt'>): boolean {
  return track.closedAt !== null;
}

/** Hosted by an area the person may see — the second layer of defence behind `visibleAreas`. */
export function userVisibleTracks(tracks: readonly Track[], areas: readonly Area[]): Track[] {
  const userAreaIds = new Set(visibleAreas(areas).map((area) => area.id));
  return tracks.filter((track) => userAreaIds.has(track.areaId));
}

export const UNTITLED_TRACK_LABEL = 'Untitled track';

/** Recognizes blank titles and the Kernel's persisted default title. */
export function isUntitledTrackTitle(title: string): boolean {
  const trimmed = title.trim();
  return trimmed === '' || trimmed.toLowerCase() === UNTITLED_TRACK_LABEL.toLowerCase();
}

/** One display fallback for tracks created without a title. */
export function trackDisplayTitle(title: string): string {
  return title.trim() || UNTITLED_TRACK_LABEL;
}

function startOfDay(day: Date): number {
  const start = new Date(day);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

function endOfDay(day: Date): number {
  const end = new Date(day);
  end.setHours(23, 59, 59, 999);
  return end.getTime();
}

/**
 * Every track whose `[createdAt, closedAt ?? nowMs]` interval overlaps the local day owning `day`;
 * endpoints inclusive, sorted by `createdAt` then id.
 */
export function activeTracksOn(tracks: readonly Track[], day: Date, nowMs: number): Track[] {
  const dayStart = startOfDay(day);
  const dayEnd = endOfDay(day);
  const matched = tracks.filter((track) => {
    const end = track.closedAt ?? nowMs;
    return track.createdAt <= dayEnd && end >= dayStart;
  });
  return matched.sort((left, right) => (left.createdAt !== right.createdAt
    ? left.createdAt - right.createdAt
    : left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}
