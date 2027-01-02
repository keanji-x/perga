import { describe,expect,it } from 'vitest';


import { performApiRequest } from '../api/client.js';
import { trackAggregateSnapshotDtoSchema, trackDtoSchema, trackOverlayItemDtoSchema, type TrackOverlayItemDto } from '../api/perga-v1.js';
import { decodeWireEvent } from '../api/schemas.js';
import type { Area } from './area.js';
import {
AREA_TRACK_LIMIT,
NEUTRAL_ACTIVITY,UNTITLED_TRACK_LABEL,
activeTracksOn,
createTerminalOperation,
createTrackOperation,
hasFailed,isBlankForKernel,isClosed,
isUntitledTrackTitle,
isWorking,
limitAreaTracks,
needsUserAttention,
railAreaTracks,
sortAreaTracksByRecent,
toTrack,
trackActivitiesFromOverlays,
trackActivityFromOverlay,
trackActivityFromSnapshot,
trackActivityState,trackIndicatorOf,trackWorkingKind,groupTrackIndicator,
trackDetailOperation,trackWorkspaceOptionsOperation,
trackDisplayTitle,
trackRecentAt,tracksInAreaOperation,
updateTrackOperation,
userVisibleTracks,
type Track
} from './track.js';


const baseWire = { workspaceDriver: 'direct', workspaceSpec: {},
  id: 'w1', areaId: 'c1', title: 'Ship it', sortOrder: 1,
  hasCompute: false, computeRev: 0,
  createdAtMs: 1_000, updatedAtMs: 1_000,
};

function track(overrides: Partial<Track>): Track {
  return {
    id: 'w', areaId: 'c', title: 't', sort: 1, cwd: '/tmp', isolation: 'none', agentCwd: '/tmp',
    pinnedAt: null, closedAt: null, createdAt: 0, updatedAt: 0,
    templateId: null, templateTitle: null, templateInputs: {}, templateHeaderView: null,
    ...NEUTRAL_ACTIVITY,
    ...overrides,
  };
}

const DAY = 24 * 60 * 60 * 1000;

describe('track aggregate HTTP decode', () => {
  it('returns the authoritative DTO without synthesizing cards or revision metadata', async () => {
    const body = { track: baseWire,
      report: { pinnedMarkdown: '', pinnedRev: 0, docRev: 7, blocks: [] }, sessions: [], tasks: [], openAsks: [] };
    const result = await performApiRequest({
      send: () => Promise.resolve({ status: 200, statusText: 'OK', body }),
    }, trackDetailOperation('w1'));
    expect(result).toMatchObject({ status: 'ready', value: {
      track: { id: 'w1', areaId: 'c1' }, report: { pinnedMarkdown: '', pinnedRev: 0, docRev: 7 }, sessions: [],
    } });
    expect(trackDetailOperation('w1').responseSchema.safeParse({ track: baseWire }).success).toBe(false);
  });
});

describe('track wire decode', () => {
  it('fills the kernel serde defaults so the decoded track has no optional fields', () => {
    const parsed = trackDtoSchema.parse(baseWire);
    expect(parsed).toMatchObject({
      cwd: '', workspaceDriver: 'direct',
    });
  });

  it('keeps explicit wire values over the defaults', () => {
    const parsed = trackDtoSchema.parse({ ...baseWire, cwd: '/srv', closedAtMs: 7 });
    expect(parsed.cwd).toBe('/srv');
    expect(parsed.closedAtMs).toBe(7);
  });

  it('drops server fields this slice does not model instead of failing the decode', () => {
    expect(trackDtoSchema.safeParse({ ...baseWire, templateId: null, purpose: null }).success).toBe(true);
  });

  it('maps the wire row onto the camelCase domain shape', () => {
    expect(toTrack(trackDtoSchema.parse({ ...baseWire, pinnedAtMs: 42 }))).toEqual(track({
      id: 'w1', areaId: 'c1', title: 'Ship it', cwd: '', isolation: 'none', agentCwd: '', pinnedAt: 42, createdAt: 1_000,
      updatedAt: 1_000,
    }));
  });

  it('preserves the origin Track ID and treats a null origin as absent', () => {
    const child = trackDtoSchema.parse({ ...baseWire, originTrackId: 'trk_origin' });
    expect(toTrack(child).originTrackId).toBe('trk_origin');
    expect(toTrack(trackDtoSchema.parse({ ...baseWire, originTrackId: null })).originTrackId).toBeUndefined();
    const event = decodeWireEvent({ eventId: 1, createdAtMs: 2, kind: 'track.updated', payload: child });
    expect(event).toMatchObject({ status: 'ready', value: { data: { originTrackId: 'trk_origin' } } });
  });

  it('roots the agent at the track worktree when the kernel made one (#1830), else at the checkout', () => {
    const worktree = '/repo/.claude/worktrees/track-w1';
    const attached = toTrack(trackDtoSchema.parse({
      ...baseWire, cwd: '/repo', workspaceDriver: 'vcs-workspace', workspaceSpec: { worktreePath: worktree },
    }));
    expect(attached.cwd).toBe('/repo');
    expect(attached.agentCwd).toBe(worktree);
    const managed = toTrack(trackDtoSchema.parse({
      ...baseWire, cwd: '/w', workspaceDriver: 'managed',
    }));
    expect(managed.agentCwd).toBe('/w');
  });

  it('percent-encodes the area id into the list path', () => {
    expect(tracksInAreaOperation('a/b').path).toBe('/api/v1/areas/a%2Fb/tracks?includeClosed=true');
  });
});

describe('track create operation', () => {

  it('carries the draft key on every create', () => {
    const keyed = createTrackOperation(
      { areaId: 'area', provider: 'codex', permissionMode: 'live-mode' },
      'draft-key',
    );
    expect(keyed.headers).toEqual({ 'Idempotency-Key': 'draft-key' });
    expect(keyed.path).toBe('/api/v1/tracks');
    expect(keyed.body).toMatchObject({ permissionMode: 'live-mode' });
  });
});

describe('card operations', () => {

  it('mints a terminal card on its own atomic endpoint, not the generic one', () => {
    const operation = createTerminalOperation('w1', {}, 'intent-key');
    expect(operation.method).toBe('POST');
    expect(operation.path).toBe('/api/v1/tracks/w1/terminals');
    expect(operation.headers).toEqual({ 'Idempotency-Key': 'intent-key' });
  });
});

describe('open and closed', () => {
  it('reads closed from closedAt alone', () => {
    expect(isClosed(track({ closedAt: null }))).toBe(false);
    expect(isClosed(track({ closedAt: 5 }))).toBe(true);
  });

  it('builds the reopen PATCH without a parallel endpoint', () => {
    const operation = updateTrackOperation('w/1', { closed: false });
    expect(operation).toMatchObject({
      method: 'PATCH', path: '/api/v1/tracks/w%2F1', body: { closed: false },
    });
  });

  it('falls back to a single untitled label', () => {
    expect(trackDisplayTitle('   ')).toBe(UNTITLED_TRACK_LABEL);
    expect(trackDisplayTitle(' Ship ')).toBe('Ship');
  });

  it('recognizes blank titles and the persisted untitled label', () => {
    expect(isUntitledTrackTitle('')).toBe(true);
    expect(isUntitledTrackTitle(' \t ')).toBe(true);
    expect(isUntitledTrackTitle('Untitled Track')).toBe(true);
    expect(isUntitledTrackTitle('  UNTITLED TRACK  ')).toBe(true);
    expect(isUntitledTrackTitle('Untitled Track investigation')).toBe(false);
  });
});

describe('activity predicates read only the kernel activity overlay (INV-APP-118)', () => {
  it('does not derive attention or failure from the open/closed state', () => {
    const closed = track({ closedAt: 5, attention: 'none' });
    expect(needsUserAttention(closed)).toBe(false);
    expect(hasFailed(closed)).toBe(false);
    expect(trackActivityState(closed, false)).toBe('quiet');
  });

  it('does not derive working from an open track', () => {
    expect(isWorking(track({ closedAt: null, working: false }))).toBe(false);
    expect(trackActivityState(track({ closedAt: null, working: false }), false)).toBe('quiet');
    expect(isWorking(track({ closedAt: 5, working: true }))).toBe(true);
    expect(trackActivityState(track({ closedAt: 5, working: true }), false)).toBe('working');
  });

  it('reads attention and failure from the overlay verdict', () => {
    expect(needsUserAttention(track({ attention: 'input' }))).toBe(true);
    expect(hasFailed(track({ attention: 'input' }))).toBe(false);
    expect(hasFailed(track({ closedAt: 5, attention: 'failed' }))).toBe(true);
    expect(needsUserAttention(track({ closedAt: 5, attention: 'failed' }))).toBe(false);
    expect(trackActivityState(track({ attention: 'input', working: true }), true)).toBe('attention');
    expect(trackActivityState(track({ attention: 'failed', working: true }), true)).toBe('failed');
    expect(trackActivityState(track({ attention: 'none', working: false }), true)).toBe('unread');
  });
});

describe('trackActivityFromOverlay & trackActivitiesFromOverlays', () => {
  const item = (over: Partial<TrackOverlayItemDto> = {}): TrackOverlayItemDto => ({
    trackId: 't1',
    areaId: 'a1',
    isWorking: false,
    isAgentWorking: false,
    isFlowWorking: false,
    isFlowWaiting: false,
    openAskCount: 0,
    pendingApprovalCount: 0,
    hasBlockedSession: false,
    workspaceFailed: false,
    notifiableSessions: [],
    updatedAtMs: 100,
    previewText: null,
    previewKind: null,
    ...over,
  });

  it('decodes legacy overlays and projects each bounded preview kind into track activity', () => {
    const legacy = { trackId: 't1', areaId: 'a1' };
    expect(trackActivityFromOverlay(trackOverlayItemDtoSchema.parse(legacy))).toMatchObject({
      previewText: null, previewKind: null,
    });
    expect(trackActivityFromOverlay(trackOverlayItemDtoSchema.parse({
      ...legacy, previewText: null, previewKind: null,
    }))).toMatchObject({ previewText: null, previewKind: null });
    for (const kind of ['ask', 'error', 'reply', 'summary']) {
      const wire = trackOverlayItemDtoSchema.parse({ ...legacy, previewText: 'Preview', previewKind: kind });
      expect(trackActivityFromOverlay(wire)).toMatchObject({ previewText: 'Preview', previewKind: kind });
    }
    expect(trackOverlayItemDtoSchema.safeParse({ ...legacy, previewKind: 'unknown' }).success).toBe(false);
  });

  it('maps blocked sessions and workspace failures to failed, asks/approvals to input, and otherwise none', () => {
    expect(trackActivityFromOverlay(item({ hasBlockedSession: true, openAskCount: 1, isWorking: true }))).toMatchObject({
      attention: 'failed', working: true, recentAt: 100,
    });
    expect(trackActivityFromOverlay(item({ workspaceFailed: true }))).toMatchObject({
      attention: 'failed', working: false,
    });
    expect(trackActivityFromOverlay(item({ pendingApprovalCount: 1 }))).toMatchObject({
      attention: 'input', working: false,
    });
    expect(trackActivityFromOverlay(item())).toMatchObject({
      attention: 'none', working: false,
    });
  });

  it('indexes overlays by trackId without mutating the input or sharing containers', () => {
    const rows = [
      item({ trackId: 't1', isWorking: true, updatedAtMs: 150, notifiableSessions: [{ sessionId: 's1', lastNotifiableTurnAtMs: 120 }] }),
      item({ trackId: 't2', updatedAtMs: Number.NaN }),
    ];
    const map = trackActivitiesFromOverlays(rows);
    expect(map.get('t1')).toMatchObject({
      working: true, attention: 'none', recentAt: 150,
      notifiableSessions: [{ sessionId: 's1', lastNotifiableTurnAtMs: 120 }],
    });
    expect(map.get('t2')).toEqual(NEUTRAL_ACTIVITY);
    expect(map.has('missing')).toBe(false);
  });
});

describe('Track indicator precedence', () => {
  const watch = track({ flowWaiting: true });
  const flow = track({ working: true, flowWorking: true, flowWaiting: true });
  const both = { ...flow, agentWorking: true };
  it('keeps a watch quiet, preserving unread and execution priority in one slot', () => {
    expect(trackWorkingKind(NEUTRAL_ACTIVITY)).toBeUndefined();
    expect(trackIndicatorOf(watch, false)).toEqual({
      listActivity: 'quiet', indicatorState: 'working', workingKind: 'watch', accessibleBit: 'watching',
    });
    expect(trackIndicatorOf(watch, true)).toMatchObject({ listActivity: 'unread', indicatorState: 'unread', accessibleBit: '' });
    expect(trackIndicatorOf(flow, true)).toMatchObject({ listActivity: 'working', workingKind: 'flow', accessibleBit: 'flow running' });
    expect(trackIndicatorOf(both, true)).toMatchObject({ workingKind: 'agent', accessibleBit: 'agent and flow running' });
    expect(trackIndicatorOf({ ...both, attention: 'input' }, true).indicatorState).toBe('attention');
    expect(trackIndicatorOf({ ...both, attention: 'failed' }, true).indicatorState).toBe('failed');
  });

  it('bubbles execution over unread and unread over watches irrespective of order', () => {
    const unread = track({});
    const isUnread = (item: Track) => item === unread;
    const items = [track({}), watch, unread, flow, both];
    for (const expected of ['agent', 'flow', 'unread', 'watch', 'quiet']) {
      for (const group of [items, items.toReversed()]) {
        const top = groupTrackIndicator(group, isUnread);
        expect(top?.workingKind ?? top?.indicatorState).toBe(expected);
      }
      items.pop();
    }
    expect(limitAreaTracks([watch, flow, both], 0, null)).toEqual({ rows: [flow, both], hiddenCount: 1 });
  });
});

describe('Area recent-activity order', () => {
  it('orders by the newest finite row or activity time, then sort and bytewise id', () => {
    const rows = [
      track({ id: 'b', sort: 1, updatedAt: 20, recentAt: 100 }),
      track({ id: 'a', sort: 1, updatedAt: 100, recentAt: 30 }),
      track({ id: 'z', sort: 0, updatedAt: 100, recentAt: null }),
      track({ id: 'bad', sort: 0, updatedAt: Number.NaN, createdAt: 5, recentAt: Number.POSITIVE_INFINITY }),
    ];
    expect(sortAreaTracksByRecent(rows).map((row) => row.id)).toEqual(['z', 'a', 'b', 'bad']);
    expect(trackRecentAt(rows[3])).toBe(5);
  });

  it('returns a new array without mutating its source or Track objects', () => {
    const old = track({ id: 'old', sort: 1, updatedAt: 1 });
    const recent = track({ id: 'recent', sort: 2, updatedAt: 2 });
    const source = [old, recent];
    const sorted = sortAreaTracksByRecent(source);
    expect(sorted.map((row) => row.id)).toEqual(['recent', 'old']);
    expect(source).toEqual([old, recent]);
    expect(sorted[0]).toBe(recent);
  });
});

describe('Track snapshot activity sources', () => {
  const session = (id: string, status: string) => ({
    id, trackId: baseWire.id, provider: 'codex', title: id, status, contextUsage: null, createdAtMs: 1, updatedAtMs: 1,
  });
  const task = (id: string, status: string, sessionId?: string) => ({
    id, trackId: baseWire.id, blockId: `flow:${id}`, taskKey: id, kind: 'command', status, sessionId,
    createdAtMs: 1, updatedAtMs: 1,
  });
  const snapshot = trackAggregateSnapshotDtoSchema.parse({
    track: baseWire, report: { pinnedMarkdown: '', pinnedRev: 0 }, workspacePreparation: 'failed',
    sessions: [
      { ...session('lead', 'idle'), isLead: true, title: 'Primary' },
      session('blocked', 'unknown'), session('working', 'compacting'),
      { ...session('archived', 'running'), archivedAtMs: 2 },
    ],
    tasks: [task('cli', 'verifying'), task('worker', 'running', 'working')],
    pendingApprovals: ['approval1', 'approval2'].map(id => ({
      id, executionId: 'execution', sessionId: 'archived', title: 'Approval', options: [], createdAtMs: 1,
    })),
    openAsks: [{ id: 'ask', delivery: 'wake', trackId: baseWire.id, status: 'open', questions: [], createdAtMs: 1 }],
  });

  it('separates active session ownership, borrowed Lead runs and passive watches like the overlay', () => {
    const lead = session('lead', 'running');
    const worker = session('worker', 'queued');
    const watch = { ...task('watch', 'running'), kind: 'flow_watch' };
    const project = (changes: object) => trackActivityFromSnapshot(trackAggregateSnapshotDtoSchema.parse({
      track: baseWire, report: { pinnedMarkdown: '', pinnedRev: 0 }, ...changes,
    }));
    const idle = { working: false, agentWorking: false, flowWorking: false, flowWaiting: false };
    const flow = { ...idle, working: true, flowWorking: true };
    const agent = { ...idle, working: true, agentWorking: true };
    expect(project({ sessions: [lead] })).toMatchObject(agent);
    expect(project({ sessions: [{ ...lead, archivedAtMs: 1 }] })).toMatchObject(idle);
    expect(project({ sessions: [worker], tasks: [task('build', 'pending', 'worker')] })).toMatchObject(flow);
    expect(project({ sessions: [worker], tasks: [task('build', 'running', 'worker')] })).toMatchObject(flow);
    expect(project({ sessions: [worker], tasks: [{ ...task('build', 'running', 'worker'), context: { flowNode: true } }] }))
      .toMatchObject({ ...flow, cards: { worker: 'working' }, activitySources: [
        { kind: 'session_working', target: { sessionId: 'worker' } },
        { kind: 'task_running', target: { blockId: 'flow:build', sessionId: null } },
      ] });
    expect(project({ sessions: [worker], tasks: [task('build', 'done', 'worker')] })).toMatchObject(agent);
    expect(project({ workspacePreparation: 'pending' })).toMatchObject(flow);
    expect(project({ tasks: [task('gate', 'verifying')] })).toMatchObject(flow);
    expect(project({ tasks: [watch] })).toMatchObject({ ...idle, flowWaiting: true,
      activitySources: [{ kind: 'task_waiting', reason: 'Watching' }] });
    expect(project({ tasks: [{ ...watch, status: 'verifying' }] })).toMatchObject(idle);
    for (const reuse of [{ kind: 'flow_wake', context: { flowNode: true } },
      { kind: 'agent', context: { flowNode: true, reuseSession: true } }]) {
      expect(project({ sessions: [lead], tasks: [{ ...task('call', 'running', 'lead'), ...reuse }] }))
        .toMatchObject({ ...flow, agentWorking: true });
    }
    const parallel = { sessions: [lead], tasks: [watch, task('build', 'running')] };
    expect(project(parallel)).toMatchObject({ ...flow, agentWorking: true, flowWaiting: true,
      activitySources: [{ kind: 'session_working' }, { kind: 'task_running' }, { kind: 'task_waiting' }] });
    expect(project({ ...parallel, track: { ...baseWire, closedAtMs: 10 } })).toMatchObject(idle);
  });

  it('groups waiting inputs, preserves archived destinations, and avoids a duplicate worker task', () => {
    const activity = trackActivityFromSnapshot(snapshot);
    expect(activity.activitySources).toEqual([
      { id: 'workspace', state: 'failed', kind: 'workspace_failed', label: 'Workspace',
        reason: 'Workspace setup failed', target: { kind: 'workspace' } },
      { id: 'session:blocked', state: 'failed', kind: 'session_blocked', label: 'blocked',
        reason: 'Status unknown', target: { kind: 'conversation', sessionId: 'blocked' } },
      { id: 'approval:archived', state: 'attention', kind: 'approval', label: 'archived',
        reason: '2 approvals waiting', target: { kind: 'conversation', sessionId: 'archived', archived: true } },
      { id: 'ask:lead', state: 'attention', kind: 'ask', label: 'Primary',
        reason: 'Waiting for answer', target: { kind: 'conversation', sessionId: 'lead', archived: false } },
      { id: 'session:working', state: 'working', kind: 'session_working', label: 'working',
        reason: 'Compacting', target: { kind: 'conversation', sessionId: 'working' } },
      { id: 'task:cli', state: 'working', kind: 'task_running', label: 'cli',
        reason: 'Verifying', target: { kind: 'task', taskId: 'cli', blockId: 'flow:cli', sessionId: null } },
    ]);
    expect(activity).toMatchObject({ working: true, attention: 'failed', cards: { blocked: 'failed', lead: 'input', working: 'working' } });
    expect(activity.cards.archived).toBeUndefined();
  });

  it('projects workspace preparation while running and suppresses sources when closed', () => {
    expect(trackActivityFromSnapshot({ ...snapshot, workspacePreparation: 'pending' }).activitySources.at(-1))
      .toEqual({ id: 'workspace', state: 'working', kind: 'workspace_pending', label: 'Workspace',
        reason: 'Preparing workspace', target: { kind: 'workspace' } });
    expect(trackActivityFromSnapshot({ ...snapshot, track: { ...snapshot.track, closedAtMs: 10 } }))
      .toMatchObject({ activitySources: [], working: false, attention: 'none', cards: {}, attentionItems: [] });
  });

  it('keeps working true when the only running session is also paused on approval', () => {
    const runningApproval = trackAggregateSnapshotDtoSchema.parse({
      track: baseWire, report: { pinnedMarkdown: '', pinnedRev: 0 },
      sessions: [session('reviewer', 'running')],
      tasks: [],
      pendingApprovals: [{ id: 'a1', executionId: 'e1', sessionId: 'reviewer', title: 'Approve', options: [], createdAtMs: 1 }],
      openAsks: [],
    });
    expect(trackActivityFromSnapshot(runningApproval)).toMatchObject({
      working: true, attention: 'input', cards: { reviewer: 'input' },
    });
  });
});

describe('limitAreaTracks', () => {
  it('retains working and waiting tracks alongside the first rows and current track', () => {
    const rows = [track({ id: 'first' }), track({ id: 'quiet' }), track({ id: 'waiting', attention: 'input' }),
      track({ id: 'running', working: true }), track({ id: 'failed', attention: 'failed' }), track({ id: 'current' })];
    const limited = limitAreaTracks(rows, 1, 'current');
    expect(limited.rows.map(row => row.id)).toEqual(['first', 'waiting', 'running', 'failed', 'current']);
    expect(limited.hiddenCount).toBe(1);
  });

  const ids = (count: number) => Array.from({ length: count }, (_, index) => track({ id: `t${index + 1}` }));
  const shown = (rows: readonly Track[]) => rows.map((row) => row.id);

  it('keeps the first five in order and counts the rest as hidden', () => {
    expect(AREA_TRACK_LIMIT).toBe(5);
    const limited = limitAreaTracks(ids(7), AREA_TRACK_LIMIT, null);
    expect(shown(limited.rows)).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(limited.hiddenCount).toBe(2);
  });

  it('hides nothing at or under the limit', () => {
    for (const count of [0, 1, 5]) {
      const limited = limitAreaTracks(ids(count), AREA_TRACK_LIMIT, null);
      expect(shown(limited.rows), `${count}`).toEqual(shown(ids(count)));
      expect(limited.hiddenCount, `${count}`).toBe(0);
    }
  });

  it('does not repeat an open Track that is already among the first five', () => {
    const limited = limitAreaTracks(ids(7), AREA_TRACK_LIMIT, 't3');
    expect(shown(limited.rows)).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(limited.hiddenCount).toBe(2);
  });

  it('keeps an open sixth Track, leaving nothing hidden', () => {
    const limited = limitAreaTracks(ids(6), AREA_TRACK_LIMIT, 't6');
    expect(shown(limited.rows)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6']);
    expect(limited.hiddenCount).toBe(0);
  });

  it('keeps an open seventh Track at its own position, last, without counting it as hidden', () => {
    const limited = limitAreaTracks(ids(8), AREA_TRACK_LIMIT, 't7');
    expect(shown(limited.rows)).toEqual(['t1', 't2', 't3', 't4', 't5', 't7']);
    expect(limited.hiddenCount).toBe(2);
    const seven = limitAreaTracks(ids(7), AREA_TRACK_LIMIT, 't7');
    expect(shown(seven.rows)).toEqual(['t1', 't2', 't3', 't4', 't5', 't7']);
    expect(seven.hiddenCount).toBe(1);
  });

  it('ignores an open Track that is not in this Area', () => {
    const limited = limitAreaTracks(ids(7), AREA_TRACK_LIMIT, 'elsewhere');
    expect(shown(limited.rows)).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(limited.hiddenCount).toBe(2);
  });

  it('leaves its input untouched', () => {
    const source = ids(7);
    const before = [...source];
    const limited = limitAreaTracks(source, AREA_TRACK_LIMIT, 't7');
    expect(source).toEqual(before);
    expect(limited.rows).not.toBe(source);
    expect(limited.rows[0]).toBe(source[0]);
  });
});

describe('railAreaTracks', () => {
  // t1 open; t2 closed and unread; t3 closed and open in the view; t4 closed, read and elsewhere.
  const source = [
    track({ id: 't1' }),
    track({ id: 't2', closedAt: 5 }),
    track({ id: 't3', closedAt: 5 }),
    track({ id: 't4', closedAt: 5 }),
  ];
  const unread = (row: Track) => row.id === 't2';
  const shown = (rows: readonly Track[]) => rows.map((row) => row.id);

  it('railAreaTracks keeps open, unread and active tracks', () => {
    expect(shown(railAreaTracks(source, 't3', unread, false))).toEqual(['t1', 't2', 't3']);
    expect(shown(railAreaTracks(source, null, unread, false))).toEqual(['t1', 't2']);
    expect(shown(railAreaTracks(source, null, () => false, false))).toEqual(['t1']);
  });

  it('keeps every track, in order, when the Area shows closed ones', () => {
    expect(shown(railAreaTracks(source, null, () => false, true))).toEqual(['t1', 't2', 't3', 't4']);
  });

  it('leaves its input untouched', () => {
    const before = [...source];
    const rows = railAreaTracks(source, null, () => false, true);
    expect(source).toEqual(before);
    expect(rows).not.toBe(source);
  });
});

describe('activeTracksOn', () => {
  const day = new Date(2026, 7, 10, 12, 0, 0);
  const dayStart = new Date(2026, 7, 10, 0, 0, 0).getTime();
  const dayEnd = new Date(2026, 7, 10, 23, 59, 59, 999).getTime();
  const now = day.getTime();

  it('includes an open track created before the day and still running', () => {
    const open = track({ id: 'open', createdAt: dayStart - DAY, closedAt: null });
    expect(activeTracksOn([open], day, now).map((w) => w.id)).toEqual(['open']);
  });

  it('includes a track created in the last millisecond of the day', () => {
    const late = track({ id: 'late', createdAt: dayEnd, closedAt: null });
    expect(activeTracksOn([late], day, now).map((w) => w.id)).toEqual(['late']);
  });

  it('includes a track that ended exactly at the start of the day', () => {
    const edge = track({ id: 'edge', createdAt: dayStart - DAY, closedAt: dayStart });
    expect(activeTracksOn([edge], day, now).map((w) => w.id)).toEqual(['edge']);
  });

  it('excludes a track that ended before the day and one created after it', () => {
    const before = track({ id: 'before', createdAt: dayStart - 2 * DAY, closedAt: dayStart - 1 });
    const after = track({ id: 'after', createdAt: dayEnd + 1, closedAt: null });
    expect(activeTracksOn([before, after], day, now)).toEqual([]);
  });

  it('orders oldest first and breaks ties by id', () => {
    const b = track({ id: 'b', createdAt: dayStart + 10 });
    const a = track({ id: 'a', createdAt: dayStart + 10 });
    const older = track({ id: 'z', createdAt: dayStart + 1 });
    expect(activeTracksOn([b, a, older], day, now).map((w) => w.id)).toEqual(['z', 'a', 'b']);
  });

  it('does not mutate the input list', () => {
    const list = [track({ id: 'b', createdAt: dayStart + 2 }), track({ id: 'a', createdAt: dayStart + 1 })];
    activeTracksOn(list, day, now);
    expect(list.map((w) => w.id)).toEqual(['b', 'a']);
  });
});

describe('userVisibleTracks', () => {
  const userArea: Area = {
    id: 'c1', name: 'Work', color: '#123456', sort: 1, kind: 'user',
    defaultTemplateId: null, defaultCwd: null, createdAt: 0, updatedAt: 0,
  };
  const systemArea: Area = {
    id: 'sys', name: 'Kernel', color: '#000000', sort: 0, kind: 'system',
    defaultTemplateId: null, defaultCwd: null, createdAt: 0, updatedAt: 0,
  };
  const mine = track({ id: 'w1', areaId: 'c1' });
  const scaffolding = track({ id: 'w-sys', areaId: 'sys' });
  const closed = track({ id: 'w2', areaId: 'c1', closedAt: 1 });

  it('[E2E-INV-SHELL-003] drops tracks hosted by the system area', () => {
    expect(userVisibleTracks([mine, scaffolding], [userArea, systemArea]).map((w) => w.id))
      .toEqual(['w1']);
  });

  it('keeps closed tracks and drops tracks whose area is absent from the list', () => {
    expect(userVisibleTracks([mine, closed], [userArea]).map((w) => w.id)).toEqual(['w1', 'w2']);
    expect(userVisibleTracks([mine], [])).toEqual([]);
  });
});

/* The kernel trims on the Unicode `White_Space` property, which JS `trim()` does not match exactly. */
describe('isBlankForKernel', () => {
  it('is true for the empty string and for ordinary JS whitespace', () => {
    expect(isBlankForKernel('')).toBe(true);
    expect(isBlankForKernel('   ')).toBe(true);
    expect(isBlankForKernel('\t\n\r ')).toBe(true);
  });

  it('is true for U+00A0 NO-BREAK SPACE, which both sides call whitespace', () => {
    expect(isBlankForKernel('\u00A0')).toBe(true);
  });

  it('is true for U+0085 NEXT LINE, which JS trim() leaves standing', () => {
    expect(isBlankForKernel('\u0085')).toBe(true);
    expect('\u0085'.trim()).not.toBe('');
  });

  it('is false as soon as there is anything to say', () => {
    expect(isBlankForKernel('hi')).toBe(false);
    expect(isBlankForKernel('  keep indentation  ')).toBe(false);
    expect(isBlankForKernel('\u0085x\u0085')).toBe(false);
  });
});

describe('template report projection', () => {
  const template = {
    templateId: 'dev', templateTitle: 'Dev', templateInputs: { repository: 'perga' },
    templateHeaderView: { badges: [{ label: 'Ready', tone: 'success' }], rules: [{ label: 'Review', text: 'Check tests' }] },
  };
  const dto = () => trackDtoSchema.parse({ ...baseWire, ...template });

  it('preserves every template field through the production HTTP projection', () => {
    expect(toTrack(dto())).toMatchObject(template);
  });

  it('preserves every template field on track.updated events', () => {
    const event = decodeWireEvent({ eventId: 1, createdAtMs: 2, kind: 'track.updated', payload: dto() });
    expect(event).toMatchObject({ status: 'ready', value: { data: template } });
  });

  it('defaults omitted template fields for historical rows', () => {
    expect(toTrack(trackDtoSchema.parse(baseWire))).toMatchObject({
      templateId: null, templateTitle: null, templateInputs: {}, templateHeaderView: null,
    });
  });
});

it('preserves an explicit local workspace target', () => {
  expect(trackWorkspaceOptionsOperation('area-1', '/tmp/x', undefined, 'local').path).toContain('targetId=local');
});


it('writes only declared Host Track fields, even when a caller object has extra properties', () => {
  const body = { areaId: 'area', provider: 'runtime/future', reasoningEffort: 'deep', templateId: 'template', templateInputs: { x: 1 },
    theme: { fg: [], bg: [] }, area_id: 'ghost', planner_provider: 'ghost', attach_folder: true, recipe_id: 'ghost' };
  expect(JSON.parse(JSON.stringify(createTrackOperation(body, 'key').body))).toEqual({
    areaId: 'area', provider: 'runtime/future', reasoningEffort: 'deep', templateId: 'template', templateInputs: { x: 1 },
  });
  const patch = { title: 'Title', pinned: true, sortOrder: 2, pinned_at: 1, sort: 9, enabled_plugins: ['ghost'], lead_session_id: 'ghost' };
  expect(JSON.parse(JSON.stringify(updateTrackOperation('track', patch).body))).toEqual({ title: 'Title', pinned: true, sortOrder: 2 });
  const terminal = { title: 'Shell', theme: { fg: [], bg: [] }, sort: 3 };
  expect(JSON.parse(JSON.stringify(createTerminalOperation('track', terminal, 'key').body))).toEqual({ title: 'Shell', idempotencyKey: 'key' });
});
