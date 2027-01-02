import type { SessionSearchItemDto } from '../../../../core/api/generated/wire.ts';
import type { BootstrapDto, AgentSessionDto, ReportDocumentDto, SessionCreationReceipt, TrackAggregateSnapshotDto, TrackDto } from '../../../../core/api/perga-v1.ts';

export function fixtureTrack(id: string, overrides: Partial<TrackDto> = {}): TrackDto {
  return {
    id, areaId: 'daily-area', title: 'Track', cwd: '/tmp', workspaceDriver: 'direct', workspaceSpec: {},
    templateInputs: {}, data: {}, dataRev: 0, hasCompute: false, computeRev: 0, flowRev: 0,
    enabledPlugins: [], sortOrder: 0, createdAtMs: 1, updatedAtMs: 2, ...overrides,
  };
}

export function fixtureSession(id: string, trackId: string, overrides: Partial<AgentSessionDto> = {}): AgentSessionDto {
  return { id, trackId, isLead: false, provider: 'codex', title: null, model: null, nativeThreadId: null, epoch: 1,
    spawnDepth: 0, configVersion: 0, notifyParent: 'none', reconnectInvalidated: false, status: 'idle', hasItems: false, lastNotifiableTurnAtMs: null, contextUsage: null, archivedAtMs: null, createdAtMs: 1, updatedAtMs: 2, ...overrides };
}

export function fixtureReport(markdown = '', docRev = 1): ReportDocumentDto {
  return { pinnedMarkdown: '', pinnedRev: 0, docRev, summary: '', leadingComment: '', blocks: markdown === '' ? [] : [{ id: 'prose', rev: docRev, kind: 'prose', markdown, payload: null }] };
}

export function fixtureWidgetReport(sections: ReadonlyArray<{ title: string; use: string; id: string }>): ReportDocumentDto {
  return {
    ...fixtureReport(),
    blocks: sections.flatMap(({ title, use, id }) => [
      { id: `${id}-heading`, rev: 1, kind: 'prose', markdown: `# ${title}`, payload: null },
      { id, rev: 1, kind: 'widget', markdown: '', payload: { use, from: `val:${id}` } },
    ]),
  };
}
export function fixtureSnapshot(track: TrackDto, sessions: AgentSessionDto[] = [], report = fixtureReport()): TrackAggregateSnapshotDto {
  return { track, report, sessions, tasks: [], openAsks: [] };
}

export function fixtureCreation(session: AgentSessionDto): SessionCreationReceipt {
  return { session, firstInput: { inputId: 'first-input', turnId: 'first-turn', sessionId: session.id,
    deliveryState: 'accepted', turnStatus: 'queued' } };
}

export function fixtureBootstrap(providers = ['codex'], models: string[] = []): BootstrapDto {
  return { version: 'browser-test', providers: providers.map(provider => ({ provider, available: true, version: 'test', reason: null, models, modelCatalog: [], permissionModes: [] })), templates: [], areas: [] };
}

export function fixtureSessionSearchItem(overrides: Partial<SessionSearchItemDto> = {}): SessionSearchItemDto {
  return {
    sessionId: 'second-planner', trackId: 'daily', title: 'Other conversation', trackTitle: 'Renamed daily Track',
    areaId: 'daily-area', areaName: 'Work', trackKind: 'track', dailyDate: null, memoryAreaId: null,
    isLead: false, provider: 'codex', status: 'idle', archivedAtMs: null, trackClosedAtMs: null, updatedAtMs: 1, ...overrides,
  };
}
