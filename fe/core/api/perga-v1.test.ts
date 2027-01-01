import { workspaceForTrack } from '../domain/track.js';
import { describe,expect,it } from 'vitest';
import { z } from 'zod';
import { agentProvidersOperation,managedProvidersOperation } from '../domain/agent-providers.js';
import { sessionContextUsage } from '../domain/session-context-usage.js';
import { trackTemplatesOperation } from '../domain/track.js';
import { bootstrapOperation,whoamiOperation } from './auth.js';
import openapi from './generated/openapi.json';
import type { AgentRuntimeStatusDto, TrackDto as WireTrackDto } from './generated/wire.js';
import hostPayloads from './fixtures/unified-host-payloads.json';
import { providerStatusDtoSchema, sessionCapabilitiesSchema, sessionTurnDtoSchema, taskDtoSchema } from './perga-v1.js';

import {
areaFoldersOperation,
areaListOperation,
createAreaOperation,
deleteAreaOperation,
updateAreaOperation
} from '../domain/area.js';
import { answerAskOperation,openAsksOf } from '../domain/ask.js';
import { buildConversationTranscript,conversationItemsOperation,conversationRunOperation } from '../domain/conversation-display.js';
import { agentSessionDtoToConversation, createTrackConversationOperation, setConversationArchiveOperation } from '../domain/conversation.js';
import { compactPlannerOperation, interruptPlannerOperation, sendPlannerInputOperation } from '../domain/conversation-commands.js';
import { canSwitchSessionProvider, modelCatalogOperation, setPlannerModelOperation } from '../domain/conversation-models.js';
import { decodeEventFrame } from '../events/protocol.js';
import { initialEventState,reduceEventFrame } from '../events/reducer.js';
import { DEPLOYMENT_OWNER_USER_ID,loginOperation } from './auth.js';
import { agentSessionDtoSchema, bootstrapDtoSchema, createSessionRequestSchema, decodePergaEventEnvelope, sessionCreationReceiptSchema, sessionItemsPageDtoSchema, sessionSummarySchema, MAX_ATTACHMENT_BYTES, messageAttachmentDtoSchema, multipartMessagePayloadSchema, trackAggregateSnapshotDtoSchema, trackDataPatchResultSchema, trackDtoSchema } from './perga-v1.js';
import { decodeWireEvent } from './schemas.js';


import {
listDirectoryOperation,
listTrackWorkspaceDirectoryOperation,
readTrackWorkspaceFileOperation,
trackWorkspaceRawFileUrl,
} from '../domain/fs.js';
import { selectedReadyTemplateId } from '../domain/mentions.js';
import { plannerSwitchOperation } from '../domain/planner-switch.js';
import { readReportDocument } from '../domain/report.js';
import { readTrackReportOperation, readTrackViewsOperation } from '../domain/report-operations.js';
import {
cancelTaskOperation,
taskEvidence,
} from '../domain/task-recovery.js';
import {
createTerminalOperation,
createTrackOperation,
deleteTerminalOperation,
deleteTrackOperation,
listTrackTerminalsOperation,
trackActivitiesFromOverlays,trackActivityFromSnapshot,trackDetailOperation,trackOverlaysOperation,tracksInAreaOperation,updateTrackOperation
} from '../domain/track.js';

describe('Perga /api/v1 protocol contracts', () => {
  it.each([true, false])('reduces turn.completed with rollback fields present=%s', current => {
    const payload = { id: 't', sessionId: 's', status: 'completed', startedAtMs: 1,
      ...(current ? { hasForkAnchor: true, supersededByEpoch: null } : {}) };
    const result = decodeEventFrame({ kind: 'turn.completed', eventId: 8, trackId: 'track', payload, createdAtMs: 2 });
    if (result.status !== 'ready') throw new Error(result.error.message);
    expect(result.frame).toMatchObject({ type: 'event', event: { ev: 'turn.completed', data: { turn: { hasForkAnchor: current, supersededByEpoch: null } } } });
    expect(reduceEventFrame(initialEventState(1), result.frame).effects).toContainEqual(expect.objectContaining({ type: 'invalidate' }));
  });
  it('requires rollback fields even when unavailable', () => {
    const turn = { id: 't', sessionId: 's', status: 'completed', startedAtMs: 1 };
    expect(providerStatusDtoSchema.safeParse({ provider: 'test', available: true }).success).toBe(false);
    const capabilities = { models: [], permissionModes: [], supportsCompact: false, supportsNativeSteer: false,
      supportsSessionResume: false, supportsRollback: false, rollbackFloorTurnIndex: 0, rollbackStartsEmpty: true };
    expect(sessionCapabilitiesSchema.safeParse(capabilities).success).toBe(true);
    for (const patch of [{ supportsRollback: undefined }, { rollbackFloorTurnIndex: undefined }, { rollbackStartsEmpty: undefined },
      { rollbackFloorTurnIndex: -1 }, { rollbackFloorTurnIndex: 1.5 }])
      expect(sessionCapabilitiesSchema.safeParse({ ...capabilities, ...patch }).success).toBe(false);
    expect(sessionTurnDtoSchema.safeParse({ ...turn, supersededByEpoch: null }).success).toBe(false);
    expect(sessionTurnDtoSchema.safeParse({ ...turn, hasForkAnchor: false }).success).toBe(false);
    expect(sessionTurnDtoSchema.safeParse({ ...turn, hasForkAnchor: false, supersededByEpoch: null }).success).toBe(true);
  });
  it('preserves template presentation metadata without badge or metric count caps', () => {
    const header = {
      badges: Array.from({ length: 8 }, () => ({ label: 'Research', tone: 'accent' })),
      notice: { text: 'Pending', tone: 'info' },
      metrics: Array.from({ length: 9 }, () => ({ label: 'Sources', value: '7', spark: [1, 4, 7] })),
      rules: [{ label: 'Evidence', text: 'Verify sources' }],
    };
    const track = trackDtoSchema.parse({
      id: 'track', areaId: 'area', createdAtMs: 0, updatedAtMs: 0,
      hasCompute: false, computeRev: 0,
      templateTitle: 'Research', templateHeaderView: header,
    });
    expect(track.templateTitle).toBe('Research');
    expect(track.templateHeaderView).toEqual(header);
  });

  it('decodes historical mail and preserves the parent ID of a reply', () => {
    const envelope = { eventId: 8, areaId: 'area', trackId: 'receiver', kind: 'mail.received', createdAtMs: 1 };
    const mail = { id: 'mail', fromTrackId: 'sender', toTrackId: 'receiver', summary: 'Reply', body: 'Details', createdAtMs: 1 };
    expect(decodePergaEventEnvelope({ ...envelope, payload: mail })).toMatchObject({ status: 'ready' });
    expect(decodePergaEventEnvelope({ ...envelope, payload: { ...mail, replyToMailId: 'parent' } }))
      .toMatchObject({ status: 'ready', event: { payload: { replyToMailId: 'parent' } } });
  });

  const sampleBootstrap = {
    version: '0.1.0',
    providers: [
      { provider: 'codex', available: true, version: '0.45.0', reason: null, models: ['gpt-5', 'o3'] },
      { provider: 'claude', available: false, version: null, reason: 'claude CLI not found', models: [] },
      { provider: 'acp:antigravity', available: true, version: '1.2.0', reason: null, models: ['gemini-3.1-pro', 'gemini-3-flash'] },
      { provider: 'acp:opencode', available: true, version: '0.8.0', reason: null, models: ['deepseek/deepseek-r1'] },
    ].map(provider => ({ ...provider, supportsFork: false })),
    templates: [
      {
        id: 'feature-dev',
        title: 'Feature Development',
        description: 'End-to-end feature track',
        defaultPlugins: ['github'],
        inputsSchema: { type: 'object', properties: { branch: { type: 'string' } } },
        requireGateForReadWrite: true,
        workspaceDriver: 'vcs-workspace',
        workspaceLowerCacheDirs: ['fe/node_modules'],
        workspaceCreateCmd: null,
        workspaceCloseCmd: null,
        afterWorkerDoneCmd: null,
        flow: [],
        initialReportMarkdown: '# Plan\n\nInitial outline.',
      },
    ],
    areas: [
      {
        id: 'area_1',
        name: 'Perga Core',
        color: '#2563eb',
        defaultCwd: '/repo',
        folders: ['/repo', '/docs'],
        sortOrder: 1,
        createdAtMs: 1000,
        updatedAtMs: 2000,
      },
    ],
  };

  it('decodes GET /api/v1/bootstrap for auth, providers, models, and templates', () => {
    expect(bootstrapOperation().path).toBe('/api/v1/bootstrap');
    expect(whoamiOperation().path).toBe('/api/v1/auth/session');
    const parsed = bootstrapDtoSchema.parse(sampleBootstrap);
    expect(parsed.version).toBe('0.1.0');


    const providers = agentProvidersOperation(false).responseSchema.parse(sampleBootstrap);
    expect(providers).toHaveLength(4);
    expect(providers[0]).toMatchObject({ provider: 'codex', status: 'ready' });
    expect(providers[1]).toMatchObject({ provider: 'claude', status: 'unavailable', reason: 'claude CLI not found' });
    expect(providers[2]).toMatchObject({ provider: 'acp:antigravity', status: 'ready' });
    expect(providers[3]).toMatchObject({ provider: 'acp:opencode', status: 'ready' });

    const managed = managedProvidersOperation(true);
    expect(managed.path).toBe('/api/v1/bootstrap?scope=managed&refresh=true');
    expect(managed.responseSchema.parse(sampleBootstrap)).toHaveLength(4);

    const catalog = modelCatalogOperation({ kind: 'provider', provider: 'codex' }).responseSchema.parse(sampleBootstrap);
    expect(catalog.models.map((m) => m.model)).toEqual(['gpt-5', 'o3']);
    const agyCatalog = modelCatalogOperation({ kind: 'provider', provider: 'acp:antigravity' }).responseSchema.parse(sampleBootstrap);
    expect(agyCatalog.models.map((m) => m.model)).toEqual(['gemini-3.1-pro', 'gemini-3-flash']);
    const opencodeCatalog = modelCatalogOperation({ kind: 'provider', provider: 'acp:opencode' }).responseSchema.parse(sampleBootstrap);
    expect(opencodeCatalog.models.map((m) => m.model)).toEqual(['deepseek/deepseek-r1']);

    const templatesOp = trackTemplatesOperation();
    expect(templatesOp.path).toBe('/api/v1/templates');
    const templates = templatesOp.responseSchema.parse(sampleBootstrap.templates);
    expect(templates[0]).toMatchObject({ id: 'feature-dev', title: 'Feature Development' });
  });

  it('preserves rich provider model metadata and selects the advertised default', () => {
    const modelCatalog = [
      { model: 'first', displayName: 'First model', description: 'First description', isDefault: false,
        defaultReasoningEffort: null, supportedReasoningEfforts: [] },
      { model: 'preferred', displayName: 'Preferred model', description: 'Provider description', isDefault: true,
        defaultReasoningEffort: 'high', supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast' },
          { reasoningEffort: 'high', description: 'Thorough' },
        ] },
    ];
    const bootstrap = { ...sampleBootstrap, providers: [
      { provider: 'codex', supportsFork: false, available: true, models: ['legacy-only'], modelCatalog },
      { provider: 'acp:opencode', supportsFork: false, available: true, models: ['other-provider'] },
    ] };
    expect(bootstrapDtoSchema.parse(bootstrap).providers[0].modelCatalog).toEqual(modelCatalog);
    for (const scope of [
      { kind: 'provider' as const, provider: 'codex' as const },
      { kind: 'card' as const, cardId: 'session/a', provider: 'codex' as const },
    ]) {
      const operation = modelCatalogOperation(scope);
      const catalog = operation.responseSchema.parse(bootstrap);
      expect(catalog.models).toEqual(modelCatalog.map(entry => ({
        id: entry.model, model: entry.model, resolved_model: null,
        display_name: entry.displayName, description: entry.description, is_default: entry.isDefault,
        default_reasoning_effort: entry.defaultReasoningEffort,
        supported_reasoning_efforts: entry.supportedReasoningEfforts.map(effort => ({
          reasoning_effort: effort.reasoningEffort, description: effort.description,
        })),
      })));
      expect(catalog).toMatchObject({ source: 'live', default_source: 'config_read', default: {
        model: 'preferred', reasoning_effort: 'high', supported_reasoning_efforts: [
          { reasoning_effort: 'low', description: 'Fast' },
          { reasoning_effort: 'high', description: 'Thorough' },
        ],
      } });
      expect(operation.responseSchema.parse({ ...bootstrap, providers: [{ ...bootstrap.providers[0], available: false }] }))
        .toMatchObject({ source: 'unavailable', models: catalog.models, default: catalog.default });
    }
  });

  it('scopes a card catalog to its provider and reports provider availability', () => {
    const scope = { kind: 'card' as const, cardId: 'session/a', provider: 'acp:antigravity' as const };
    const operation = modelCatalogOperation(scope);
    expect(operation.responseSchema.parse(sampleBootstrap)).toMatchObject({
      source: 'live', models: [{ model: 'gemini-3.1-pro' }, { model: 'gemini-3-flash' }],
    });
    expect(modelCatalogOperation({ ...scope, provider: 'claude' }).responseSchema.parse(sampleBootstrap).source).toBe('unavailable');
    expect(modelCatalogOperation({ ...scope, provider: 'grok' }).responseSchema.parse(sampleBootstrap).source).toBe('unavailable');
    expect(operation.responseSchema.parse({ version: 'test', providers: [{ provider: 'acp:antigravity', supportsFork: false, available: true, models: [] }] }))
      .toMatchObject({ source: 'live', models: [] });
    expect(operation.responseSchema.safeParse({ models: [], source: 'live' }).success).toBe(false);
  });

  it('updates a session model with the v1 request and session response', () => {
    const operation = setPlannerModelOperation('session/a', { model: 'chosen', reasoning_effort: null });
    expect(operation.method).toBe('PATCH');
    expect(operation.path).toBe('/api/v1/sessions/session%2Fa');
    expect(operation.body).toEqual({ model: 'chosen', reasoningEffort: null });
    expect(operation.responseSchema.parse({
      id: 'session/a', trackId: 'track', provider: 'codex', model: 'chosen', contextUsage: null, createdAtMs: 1, updatedAtMs: 2,
    })).toMatchObject({ id: 'session/a', model: 'chosen' });

    const switched = setPlannerModelOperation('session/a', { model: 'sonnet', reasoning_effort: 'high' }, 'claude');
    expect(switched.body).toEqual({ provider: 'claude', model: 'sonnet', reasoningEffort: 'high' });
  });

  it('allows switching session provider only while an unbound session is empty and idle', () => {
    const emptyIdle = {
      ready: true,
      sessionState: 'idle',
      readonlyReason: null,
      taskId: null,
      hasHistory: false,
      hasPendingInput: false,
      busy: false,
    } as const;
    expect(canSwitchSessionProvider(emptyIdle)).toBe(true);
    expect(canSwitchSessionProvider({ ...emptyIdle, ready: false })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, sessionState: 'running' })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, readonlyReason: 'archived' })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, taskId: 'tsk_1' })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, hasHistory: true })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, hasPendingInput: true })).toBe(false);
    expect(canSwitchSessionProvider({ ...emptyIdle, busy: true })).toBe(false);
  });

  it('maps Area CRUD operations to /api/v1/areas with camelCase bodies and clearDefaultCwd', () => {
    const listOp = areaListOperation();
    expect(listOp).toMatchObject({ method: 'GET', path: '/api/v1/areas' });
    const areas = listOp.responseSchema.parse(sampleBootstrap.areas);
    expect(areas[0]).toMatchObject({ id: 'area_1', sortOrder: 1, defaultCwd: '/repo' });

    const createOp = createAreaOperation({ name: 'Infra', color: '#10b981', default_cwd: '/infra', sort: 3 }, 'idem-a1');
    expect(createOp).toMatchObject({
      method: 'POST',
      path: '/api/v1/areas',
      headers: { 'Idempotency-Key': 'idem-a1' },
      body: { name: 'Infra', color: '#10b981', defaultCwd: '/infra', sortOrder: 3 },
    });

    const patchClearOp = updateAreaOperation('area_1', { default_cwd: null });
    expect(patchClearOp).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/areas/area_1',
      body: { defaultCwd: null, clearDefaultCwd: true },
    });

    const folders = areaFoldersOperation('area_1').responseSchema.parse(sampleBootstrap.areas);
    expect(folders.map((f) => f.path)).toEqual(['/repo', '/docs']);

    expect(deleteAreaOperation('area_1')).toMatchObject({ method: 'DELETE', path: '/api/v1/areas/area_1' });
  });

  it('decodes data and compute revisions from the Track, patch receipt, and views endpoint', () => {
    const receipt = { ok: true, dataRev: 2, data: { records: [{ id: 'a' }] } };
    expect(trackDataPatchResultSchema.parse(receipt)).toEqual(receipt);
    expect(trackDataPatchResultSchema.safeParse({ ...receipt, dataRev: -1 }).success).toBe(false);

    const trackWire: WireTrackDto = hostPayloads.track;
    const track = trackDtoSchema.parse(trackWire);
    expect(track).toEqual(trackWire);
    expect(track.data).toEqual(receipt.data);
    expect(track.dataRev).toBe(2);
    expect(track.computeRev).toBe(3);
    expect(track.hasCompute).toBe(true);
    expect(trackDtoSchema.parse({ ...trackWire, computeSource: 'export default () => ({})' })).toEqual(track);
    expect(trackDtoSchema.safeParse({ ...trackWire, computeRev: undefined }).success).toBe(false);
    expect(trackDtoSchema.safeParse({ ...trackWire, hasCompute: undefined }).success).toBe(false);
    expect(trackDtoSchema.safeParse({ ...track, computeRev: -1 }).success).toBe(false);
    expect(trackDtoSchema.safeParse({ ...track, hasCompute: 42 }).success).toBe(false);
    expect(trackDtoSchema.safeParse({ ...trackWire, dataRev: -1 }).success).toBe(false);
    expect(decodeWireEvent({ eventId: 1, kind: 'track.updated', payload: trackWire, createdAtMs: 2 }))
      .toMatchObject({ status: 'ready', value: { ev: 'track.updated', data: track } });

    const operation = readTrackViewsOperation('trk_1');
    const views = operation.responseSchema.parse({
      templateId: 'demo', dataRev: 2,
      data: receipt.data, computed: { total: 1 }, computeRev: 3,
    });
    expect(operation.path).toBe('/api/v1/tracks/trk_1/views');
    expect(views.dataRev).toBe(receipt.dataRev);
    expect(views.data).toEqual(receipt.data);
    expect(views.computed).toEqual({ total: 1 });
    expect(views.computeRev).toBe(3);
    expect(operation.responseSchema.parse({ data: null, computed: null })).toMatchObject({
      data: null, computed: null, computeRev: 0,
    });
    expect(operation.responseSchema.safeParse({ computeRev: '3' }).success).toBe(false);

    const reportOp = readTrackReportOperation('trk_1');
    const report = reportOp.responseSchema.parse({
      docRev: 1, dataRev: 2, summary: 'Ledger', renderedMarkdown: '# Ledger', blocks: [], tasks: [], diagnostics: [],
    });
    expect(report.dataRev).toBe(2);
  });

  it('maps Track aggregate snapshot, tasks, report blocks, asks, and planner switch to /api/v1', () => {
    const snapshotRaw = {
      track: {
        id: 'trk_1',
        areaId: 'area_1',
        title: 'Migrate FE',
        cwd: '/repo/.worktrees/trk_1',
        workspaceDriver: 'vcs-workspace',
        workspaceSpec: { driverId: 'vcs-workspace', logicalRoot: '/repo', mergedCwd: '/repo/.worktrees/trk_1' },
        leadSessionId: 'ses_lead',
        templateId: 'feature-dev',
        templateInputs: {},
        hasCompute: false,
        computeRev: 0,
        enabledPlugins: ['github'],
        closedAtMs: null,
        pinnedAtMs: 1500,
        sortOrder: 2,
        createdAtMs: 1000,
        updatedAtMs: 2500,
      },
      report: {
        docRev: 4,
        summary: 'Stage 2 migration',
        leadingComment: '',
        blocks: [
          { id: 'b_prose1', rev: 2, kind: 'prose', sectionH1: 'Plan', markdown: '# Plan\n\nShip v1.', payload: null },
          {
            id: 'b_task1',
            rev: 1,
            kind: 'task',
            sectionH1: 'Plan',
            markdown: JSON.stringify({
              task_key: 'build-fe',
              kind: 'agent',
              provider: 'codex',
              access_mode: 'read_write',
              ready: true,
              goal: 'Update FE endpoints',
            }),
            payload: null,
          },
        ],
      },
      tasks: [
        {
          id: 'tsk_1',
          trackId: 'trk_1',
          blockId: 'b_task1',
          taskKey: 'build-fe',
          generation: 1,
          kind: 'agent',
          provider: 'codex',
          access: 'read_write',
          ready: true,
          dependsOn: [],
          goalOrCmd: 'Update FE endpoints',
          context: null,
          acceptance: null,
          gate: null,
          status: 'running',
          statusDetail: null,
          semanticVerdict: 'none',
          semanticNote: null,
          sessionId: 'ses_worker1',
          runCount: 1,
          createdAtMs: 1200,
          updatedAtMs: 2400,
        },
      ],
      sessions: [
        {
          id: 'ses_lead',
          trackId: 'trk_1',
          isLead: true,
          title: 'Lead',
          provider: 'codex',
          model: 'gpt-5',
          nativeThreadId: 'thr_1',
          epoch: 2,
          status: 'running',
          contextUsage: { usedTokens: 107_520, windowTokens: 256_000, observedAtMs: 2400, ratio: 0.42 },
          archivedAtMs: null,
          createdAtMs: 1000,
          updatedAtMs: 2500,
        },
      ],
      openAsks: [
        {
          id: 'ask_abc123',
          delivery: 'wake', sessionId: null, turnId: null,
          trackId: 'trk_1',
          status: 'open',
          questions: [{ question: 'Approve deployment?', options: ['Approve', 'Deny'], isMultiSelect: false }],
          answer: null,
          createdAtMs: 2300,
          answeredAtMs: null,
        },
      ],
      templateSnapshotSource: null,
    };

    expect(trackAggregateSnapshotDtoSchema.safeParse(snapshotRaw).success).toBe(true);
    expect(tracksInAreaOperation('area_1').path).toBe('/api/v1/areas/area_1/tracks?includeClosed=true');

    const detailOp = trackDetailOperation('trk_1');
    expect(detailOp.path).toBe('/api/v1/tracks/trk_1');
    const detail = detailOp.responseSchema.parse(snapshotRaw);
    expect(workspaceForTrack(detail.track)).toEqual({ isolation: 'worktree', agentCwd: '/repo/.worktrees/trk_1' });
    expect(detail.report.docRev).toBe(4);
    expect(detail.report.blocks.map(block => [block.id, block.rev])).toEqual([['b_prose1', 2], ['b_task1', 1]]);
    expect(detail.report.blocks.map(block => block.kind)).toEqual(['prose', 'task']);
    const acpDetail = detailOp.responseSchema.parse({ ...snapshotRaw,
      sessions: [{ ...snapshotRaw.sessions[0], provider: 'acp:antigravity' }] });
    expect(agentSessionDtoToConversation(acpDetail.sessions[0]))
      .toMatchObject({ kind: 'agent', isLead: true, provider: 'acp:antigravity' });

    const activity = trackActivityFromSnapshot(detail);
    expect(activity.working).toBe(true);
    expect(activity.attention).toBe('input');
    const asks = openAsksOf(activity.attentionItems);
    expect(asks[0]).toMatchObject({ askId: 'ask_abc123', delivery: 'wake' });
    const holdAsk = { ...snapshotRaw.openAsks[0], delivery: 'hold', sessionId: 'lead_1', turnId: 'turn_1' };
    const heldDetail = detailOp.responseSchema.parse({ ...snapshotRaw, openAsks: [holdAsk] });
    const heldActivity = trackActivityFromSnapshot(heldDetail);
    expect(openAsksOf(heldActivity.attentionItems)[0]).toMatchObject({ askId: 'ask_abc123', delivery: 'hold' });
    const holdEvent = { eventId: 44, kind: 'ask.changed', areaId: 'area_1', trackId: 'trk_1', payload: holdAsk, createdAtMs: 2300 };
    expect(decodeWireEvent(holdEvent)).toMatchObject({ status: 'ready', value: {
      ev: 'ask.changed', data: { ask: holdAsk },
    } });
    // Missing public identity is a contract error, never a reason to infer from text.
    const { delivery: omittedDelivery, ...anonymousLegacyAsk } = holdAsk;
    expect(omittedDelivery).toBe('hold');
    expect(decodeWireEvent({ ...holdEvent, payload: anonymousLegacyAsk }).status).toBe('failed');

    const answerOp = answerAskOperation('trk_1', 'ask_abc123', [{ option: 0 }], asks[0]?.questions);
    expect(answerOp).toMatchObject({
      method: 'POST',
      path: '/api/v1/sessions/trk_1/interactions/ask_abc123/respond',
      body: { answers: [{ option: 0, value: 'Approve' }] },
    });

    const createOp = createTrackOperation({
      areaId: 'area_1',
      provider: 'codex',
      title: 'New Track',
      cwd: '/repo',
      workspaceDriver: 'vcs-workspace',
      }, 'idem-t1');
    expect(createOp.path).toBe('/api/v1/tracks');
    expect(createOp.body).toMatchObject({
      areaId: 'area_1',
      provider: 'codex',
      workspaceDriver: 'vcs-workspace',
    });

    const createDirectAcpOp = createTrackOperation({
      areaId: 'area_1',
      provider: 'acp:antigravity',
      cwd: '/repo',
      workspaceDriver: 'direct',
      }, 'idem-t2');
    expect(createDirectAcpOp.body).toMatchObject({
      areaId: 'area_1',
      provider: 'acp:antigravity',
      workspaceDriver: 'direct',
    });

    expect(updateTrackOperation('trk_1', { closed: true }).path).toBe('/api/v1/tracks/trk_1');
    expect(deleteTrackOperation('trk_1').path).toBe('/api/v1/tracks/trk_1');

    const switchOp = plannerSwitchOperation('trk_1', 'ses_sub1');
    expect(switchOp).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/tracks/trk_1',
      body: { leadSessionId: 'ses_sub1' },
    });

    expect(readTrackReportOperation('trk_1').path).toBe('/api/v1/tracks/trk_1/report');
  });

  it('maps Binary Sessions (Lead + Subagent), Terminals, Files, VCS Diff, and WS envelopes', () => {
    const pageDto = {
      items: [
        { id: 1, sessionId: 'ses_lead', turnId: 'turn_1', kind: 'user', payload: { v: 1, content: 'Hello Perga', triggerKind: 'user' }, createdAtMs: 1000 },
        { id: 2, sessionId: 'ses_lead', turnId: 'turn_1', kind: 'tool_call', payload: { v: 1, callId: 'c1', name: 'report_read', args: {} }, createdAtMs: 1100 },
        { id: 3, sessionId: 'ses_lead', turnId: 'turn_1', kind: 'tool_result', payload: { v: 1, callId: 'c1', output: 'ok', isError: false }, createdAtMs: 1200 },
        { id: 4, sessionId: 'ses_lead', turnId: 'turn_1', kind: 'thinking', payload: { v: 1, text: 'Planning...' }, createdAtMs: 1250 },
        { id: 5, sessionId: 'ses_lead', turnId: 'turn_1', kind: 'assistant_text', payload: { v: 1, text: 'Report inspected.' }, createdAtMs: 1300 },
      ],
      activeTurn: null,
      state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
      session: {
        id: 'ses_lead',
        trackId: 'trk_1',
        isLead: true,
        title: 'Lead',
        provider: 'codex',
        model: 'gpt-5',
        nativeThreadId: 'thr_1',
        epoch: 2,
        status: 'idle',
        contextUsage: { usedTokens: 166_400, windowTokens: 256_000, observedAtMs: 1250, ratio: 0.65 },
        archivedAtMs: null,
        createdAtMs: 900,
        updatedAtMs: 1300,
      },
    };

    const itemsOp = conversationItemsOperation('ses_lead', null);
    expect(itemsOp.path).toBe('/api/v1/sessions/ses_lead/items?afterId=0&limit=60&latest=true');
    const page = itemsOp.responseSchema.parse(pageDto);
    const transcript = buildConversationTranscript(page.items, 'local-owner');
    expect(transcript.map((e) => (e.author === 'activity' ? `${e.author}:${e.verb}` : `${e.author}:${e.text}`))).toEqual([
      'you:Hello Perga',
      'activity:Read report',
      'activity:Thought',
      'agent:Report inspected.',
    ]);

    const run = conversationRunOperation('ses_lead').responseSchema.parse(pageDto);
    expect(sessionContextUsage(run.session)).toEqual({ used_tokens: 166_400, context_window: 256_000, percent: 65, at_ms: 1250 });
    expect(run.taskBinding == null).toBe(true);

    const acpConversations = [
      { ...pageDto.session, id: 'ses_acp1', isLead: false, provider: 'acp:opencode', title: 'ACP Assistant' },
      { ...pageDto.session, id: 'ses_acp2', isLead: false, provider: 'acp:antigravity', title: 'AGY Assistant' },
    ].map(session => agentSessionDtoToConversation(agentSessionDtoSchema.parse(session)));
    expect(acpConversations.map((c) => c.provider)).toEqual(['acp:opencode', 'acp:antigravity']);

    const createClaudeConv = createTrackConversationOperation('trk_1', 'Investigate bug', 'idem-s1', 'claude', { model: null, reasoning_effort: null });
    expect(createClaudeConv.path).toBe('/api/v1/tracks/trk_1/sessions');
    expect(createClaudeConv.body).toMatchObject({ provider: 'claude' });

    const createOpencodeConv = createTrackConversationOperation('trk_1', 'ACP help', 'idem-s2', 'acp:opencode', { model: null, reasoning_effort: null });
    expect(createOpencodeConv.body).toMatchObject({ provider: 'acp:opencode' });
    const createAgyConv = createTrackConversationOperation('trk_1', 'AGY help', 'idem-s3', 'acp:antigravity', { model: null, reasoning_effort: null });
    expect(createAgyConv.body).toMatchObject({ provider: 'acp:antigravity' });

    const msgOp = sendPlannerInputOperation('ses_lead', 'Ship it', [], 'idem-m1', true);
    expect(msgOp).toMatchObject({
      method: 'POST',
      path: '/api/v1/sessions/ses_lead/messages',
      headers: { 'Idempotency-Key': 'idem-m1' },
    });
    expect(msgOp.body).toMatchObject({ content: 'Ship it', mode: 'steer' });
    expect(interruptPlannerOperation('ses_lead').path).toBe('/api/v1/sessions/ses_lead/control');
    expect(compactPlannerOperation('ses_lead').path).toBe('/api/v1/sessions/ses_lead/control');

    expect(listTrackTerminalsOperation('trk_1').path).toBe('/api/v1/tracks/trk_1/terminals');
    expect(createTerminalOperation('trk_1', { }, 'idem-term').path)
      .toBe('/api/v1/tracks/trk_1/terminals');
    expect(deleteTerminalOperation('trk_1', 'term_1').path).toBe('/api/v1/tracks/trk_1/terminals/term_1');

    expect(readTrackWorkspaceFileOperation('trk_1', 'src/index.ts').path)
      .toBe('/api/v1/tracks/trk_1/files?path=src%2Findex.ts');
    expect(listTrackWorkspaceDirectoryOperation('trk_1').path).toBe('/api/v1/tracks/trk_1/files');

    const frame = {
      eventId: null,
      areaId: 'area_1',
      trackId: 'trk_1',
      kind: 'session.text_delta',
      payload: { sessionId: 'ses_lead', turnId: 'turn_2', sequence: 2, segment: 1, delta: 'Streaming...' },
      createdAtMs: 1500,
    };
    expect(decodePergaEventEnvelope(frame)).toMatchObject({ status: 'failed' });
    const delta = decodePergaEventEnvelope({ ...frame, payload: { ...frame.payload, offset: 3 } });
    expect(delta).toMatchObject({ status: 'ready', kind: 'delta', delta: { offset: 3 } });

    const persistent = decodeWireEvent({
      eventId: 42,
      areaId: 'area_1',
      trackId: 'trk_1',
      kind: 'report.updated',
      payload: { docRev: 5, summary: 'Updated' },
      createdAtMs: 1600,
    });
    expect(persistent).toMatchObject({ status: 'ready', value: { ev: 'report.updated' } });

    const trackUpdatedEvt = decodeWireEvent({
      eventId: 43,
      areaId: 'area_1',
      trackId: 'trk_1',
      kind: 'track.updated',
      payload: {
        id: 'trk_1',
        areaId: 'area_1',
        title: 'Migrate FE',
        cwd: '/repo/.worktrees/trk_1',
        workspaceDriver: 'vcs-workspace',
        workspaceSpec: { driverId: 'vcs-workspace', logicalRoot: '/repo', mergedCwd: '/repo/.worktrees/trk_1' },
        leadSessionId: 'ses_lead',
        templateId: 'feature-dev',
        templateInputs: {},
        enabledPlugins: [],
        closedAtMs: null,
        pinnedAtMs: null,
        sortOrder: 1,
        createdAtMs: 1000,
        updatedAtMs: 2500,
      },
      createdAtMs: 2500,
    });
    expect(trackUpdatedEvt).toMatchObject({ status: 'ready', value: {
      ev: 'track.updated', data: { areaId: 'area_1', workspaceDriver: 'vcs-workspace', hasCompute: false, computeRev: 0,
        workspaceSpec: { logicalRoot: '/repo', mergedCwd: '/repo/.worktrees/trk_1' } },
    } });
  });

  it('covers user-journey audit fixes across CHAT, CARD, and SHELL contracts', () => {
    expect(loginOperation({ username: 'u', password: 'p' })).toHaveProperty('body', { username: 'u', password: 'p' });

    // CHAT-03, CHAT-04 & CHAT-05: 10-minute timeout, SessionInputReceipt -> entry_id, and null-entryId outbox retirement
    const sendOp = sendPlannerInputOperation('ses_lead', 'Ship Perga', [], 'idem-1');
    expect(sendOp.timeoutMs).toBe(600_000);
    expect(compactPlannerOperation('ses_lead').timeoutMs).toBe(600_000);
    expect(sendOp.responseSchema.parse({
      messageId: 'inp_77', delivery: 'accepted',
      turnId: 'turn_9',
      sessionId: 'ses_lead',
      deliveryState: 'accepted',
      turnStatus: 'queued',
      resolvedAtMs: null,
    })).toEqual({ card_id: 'ses_lead', worker_session_id: 'ses_lead', entry_id: 'inp_77', delivery: 'accepted', turnId: 'turn_9', queued: false });



    // CHAT-06, CHAT-07 & CHAT-11: beforeId pagination, turn_outcome error projection, mcpToolCall content, permission_mode: null
    const cursorOp = conversationItemsOperation('ses_lead', {
      contract: 'conversation_v1',
      card_id: 'ses_lead',
      source: 'presentation',
      position: 50,
    });
    expect(cursorOp.path).toContain('&beforeId=50');
    const errorPage = conversationItemsOperation('ses_lead', null).responseSchema.parse({
      items: [
        { id: 10, sessionId: 'ses_lead', turnId: 't_err', kind: 'user', payload: { content: 'Run tool' }, createdAtMs: 100 },
        { id: 11, sessionId: 'ses_lead', turnId: 't_err', kind: 'tool_call', payload: { callId: 'c_9', name: 'custom_lookup', args: { query: 'perga' } }, createdAtMs: 110 },
        { id: 12, sessionId: 'ses_lead', turnId: 't_err', kind: 'tool_result', payload: { callId: 'c_9', output: { found: 3 }, isError: false }, createdAtMs: 120 },
        { id: 13, sessionId: 'ses_lead', turnId: 't_err', kind: 'turn_outcome', payload: { status: 'failed', error: 'Model quota exceeded' }, createdAtMs: 130 },
      ],
      hasMoreBefore: true,
      activeTurn: null,
      state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
      session: {
        id: 'ses_lead', trackId: 'trk_1', isLead: true,
        title: 'Lead', provider: 'codex', model: 'gpt-5', nativeThreadId: 'thr_1', epoch: 1,
        status: 'idle', contextUsage: null, archivedAtMs: null, createdAtMs: 90, updatedAtMs: 130,
      },
    });
    expect(errorPage.next_cursor?.position).toBe(10);
    const errorTranscript = buildConversationTranscript(errorPage.items, DEPLOYMENT_OWNER_USER_ID);
    expect(errorTranscript[0]).toMatchObject({ author: 'you', text: 'Run tool' });
    expect(errorTranscript[1]).toMatchObject({ author: 'activity' });
    if (errorTranscript[1]?.author === 'activity') {
      expect(errorTranscript[1].content).toContain('"query": "perga"');
      expect(errorTranscript[1].content).toContain('"found": 3');
    }
    expect(errorTranscript[2]).toMatchObject({
      author: 'turn',
      status: 'failed',
      message: 'Model quota exceeded',
      text: 'Model quota exceeded',
    });

    const run = conversationRunOperation('ses_lead').responseSchema.parse({
      items: [],
      activeTurn: null,
      state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, lastTurn: null, unknownDetail: null, mcpHealth: null, attachmentsSupported: false,
      session: {
        id: 'ses_lead', trackId: 'trk_1', isLead: true,
        title: 'Lead', provider: 'codex', model: 'gpt-5', nativeThreadId: 'thr_1', epoch: 1,
        status: 'idle', contextUsage: null, archivedAtMs: null, createdAtMs: 90, updatedAtMs: 130,
      },
    });
    expect(run.session.permissionMode ?? null).toBeNull();

    const setModelOp = setPlannerModelOperation('ses_lead', { model: null, reasoning_effort: null });
    expect(setModelOp).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/sessions/ses_lead',
      body: { model: null, reasoningEffort: null },
    });
    const archiveOp = setConversationArchiveOperation('trk_1', 'ses_sub1', true);
    expect(archiveOp).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/sessions/ses_sub1',
      body: { archived: true },
    });
    const cardScopedCatalog = modelCatalogOperation({ kind: 'card', cardId: 'ses_lead', provider: 'claude' })
      .responseSchema.parse(sampleBootstrap);
    expect(cardScopedCatalog.source).toBe('unavailable');
    expect(cardScopedCatalog.models).toEqual([]);

    // CHAT-09: refresh the snapshot before committing its cursor.
    const decodedSnap = decodeEventFrame({ kind: '_snapshot_required', tipId: 99 });
    expect(decodedSnap).toEqual({ status: 'ready', frame: { type: 'snapshot-required', tipId: 99 } });
    if (decodedSnap.status === 'ready') {
      const reduced = reduceEventFrame(initialEventState(1, 5), decodedSnap.frame);
      expect(reduced.state.cursor).toBe(5);
      expect(reduced.effects).toEqual([{ type: 'refresh-snapshot', tipId: 99 }]);
    }

    const hostListOp = listDirectoryOperation('/srv');
    expect(hostListOp.path).toBe('/api/v1/fs/listdir?path=%2Fsrv');
    expect(hostListOp.responseSchema.parse({
      path: '/srv',
      parent: '/',
      entries: [{ name: 'repo', isDir: true, isSymlink: false }],
    })).toEqual({
      path: '/srv',
      parent: '/',
      entries: [{ name: 'repo', is_dir: true, is_symlink: false }],
    });
    expect(trackWorkspaceRawFileUrl('trk_1', 'assets/logo.png'))
      .toBe('/api/v1/tracks/trk_1/files/raw?path=assets%2Flogo.png');

    expect(selectedReadyTemplateId('Use @`template:blank`', [{
      id: 'blank', title: 'Blank', description: null, availability: { status: 'ready' }, input_schema: {}, tasks: [],
    }])).toBe('blank');

    const evidence = taskEvidence(taskDtoSchema.parse({
      id: 'task', trackId: 'trk_1', blockId: 'block', taskKey: 'build-fe', kind: 'agent', status: 'failed',
      sessionId: 'ses_worker', runCount: 2, createdAtMs: 1000, updatedAtMs: 1420,
      workerResult: { summary: 'Partial progress' }, gateVerdict: { passed: false,
        steps: [{ name: 'test', cmd: 'npm test', exitCode: 1, passed: false, durationMs: 420, stdout: '1 failing', stderr: 'AssertionError', outputTail: '' }] },
    }));
    expect(evidence.gateSteps[0]?.output).toContain('AssertionError');
    expect(evidence.workerResult).toContain('Partial progress');
    expect(cancelTaskOperation('trk_1', 'build-fe').path).toBe('/api/v1/tracks/trk_1/tasks/build-fe/cancel');

    const agyReport = readTrackReportOperation('trk_1').responseSchema.parse({
      docRev: 2,
      summary: 'AGY task report',
      renderedMarkdown: '',
      blocks: [
        {
          id: 'b_agy',
          kind: 'task',
          markdown: '',
          payload: {
            taskKey: 'audit-agy',
            kind: 'agent',
            provider: 'acp:antigravity',
            goalOrCmd: 'Run ACP verification',
            dependsOn: ['prep'],
            ready: true,
          },
        },
        {
          id: 'b_oc',
          kind: 'task',
          markdown: '',
          payload: {
            taskKey: 'audit-oc',
            kind: 'acp:opencode',
            goal_or_cmd: 'Inspect workspace',
            ready: false,
          },
        },
      ],
      tasks: [],
      diagnostics: [],
    });
    const parsedAgyReport = readReportDocument({ ...agyReport, leadingComment: '' });
    expect(parsedAgyReport?.blocks).toMatchObject([
      { id: 'b_agy', kind: 'unsupported', declaredKind: 'task' },
      { id: 'b_oc', kind: 'unsupported', declaredKind: 'task' },
    ]);

    const overlaysOp = trackOverlaysOperation();
    expect(overlaysOp.path).toBe('/api/v1/overlays?entity_kind=track&includeClosed=true');
    expect(overlaysOp.responseSchema.parse({ tracks: [hostPayloads.overlay] })).toEqual([hostPayloads.overlay]);
    const overlays = overlaysOp.responseSchema.parse({
      tracks: [{
        trackId: 'trk_1',
        areaId: 'area_1',
        isWorking: true,
        isAgentWorking: false,
        isFlowWorking: true,
        isFlowWaiting: true,
        openAskCount: 1,
        hasFailedTask: false,
        unreadMailCount: 0,
        updatedAtMs: 5000,
      }],
    });
    const trackAct = trackActivitiesFromOverlays(overlays).get('trk_1');
    expect(trackAct).toMatchObject({ working: true, agentWorking: false, flowWorking: true, flowWaiting: true });
    expect(trackAct?.attention).toBe('input');
  });
});

// Captured from the C# DTOs using PergaJsonDefaults.ApiOptions (Never omits nulls).
it('decodes the Host creation receipt without a legacy status URL', () => {
  expect(sessionCreationReceiptSchema.parse(hostPayloads.creation)).toEqual(hostPayloads.creation);
  const operation = createTrackConversationOperation('track', 'Hello', 'create', 'codex', {
    model: null, reasoning_effort: null,
  });
  expect(createSessionRequestSchema.parse(operation.body)).toEqual(operation.body);
  expect(operation.responseSchema.parse(hostPayloads.creation)).toMatchObject({
    session: hostPayloads.creation.session, sessionInput: hostPayloads.creation.firstInput,
  });
  expect(sessionCreationReceiptSchema.parse(hostPayloads.emptyCreation)).toEqual(hostPayloads.emptyCreation);
});


it('decodes task ownership and latest evidence from the C# task fixture', () => {
  const task = taskDtoSchema.parse(hostPayloads.task);
  expect(task).toMatchObject({ sessionId: 'session', runCount: 2, outcome: 'attention', workerResult: { summary: 'Latest result' } });
  expect(taskEvidence(task)).toMatchObject({ gatePassed: false, gateSteps: [{ output: 'Check failed' }] });
  expect(task).not.toHaveProperty('latestAttemptId');
});

function publishedSessionSchema(name: 'SessionSummaryDto' | 'SessionItemsPageDto') {
  const definitions = JSON.parse(JSON.stringify(openapi.components.schemas)
    .replaceAll('#/components/schemas/', '#/$defs/')) as Record<string, z.core.JSONSchema.JSONSchema>;
  return z.fromJSONSchema({ $defs: definitions, $ref: '#/$defs/' + name });
}

it('matches published liveness timestamps and runtime counters on session reads and summaries', () => {
  const runtimeStatus: AgentRuntimeStatusDto = {
    kind: 'running', phase: 'tool', toolName: 'shell', toolCallId: null, writing: null, sinceSeq: null,
    requestId: null, inputId: null, released: null, lastTurnOutcome: null, idleActivity: null,
    pendingPrompt: null, stop: null, compaction: null,
  };
  const activity = { lastActivityAtMs: 1234, lastEventKind: 'session.runtime_status', runtimeStatus,
    mcpHealth: { status: 'unconnected', error: null } };
  const liveness = { ...activity, activeTurnId: 'turn', startedAtMs: 1230, runningBackgroundTaskCount: 1, queuedMessageCount: 2 };
  const summary = { session: hostPayloads.page.session, state: 'running', workerPaused: false,
    readonlyReason: null, pendingInteractionCount: 0, lastTurn: null, taskId: null, liveness };
  const page = { ...hostPayloads.page, ...activity };
  const invalid = [
    { mcpHealth: undefined }, { lastActivityAtMs: 'now' }, { lastActivityAtMs: 12.5 },
    { runtimeStatus: { ...runtimeStatus, sinceSeq: 1.5 } },
    { runtimeStatus: { ...runtimeStatus, idleActivity: { since: 1.5, lastEventAt: 2 } } },
    { runtimeStatus: { ...runtimeStatus, idleActivity: { since: 1, lastEventAt: 2.5 } } },
    { runtimeStatus: { ...runtimeStatus, pendingPrompt: { inputId: 'i', sinceSeq: 1.5, requestId: null, stop: null } } },
  ];
  for (const schema of [sessionSummarySchema, publishedSessionSchema('SessionSummaryDto')]) {
    expect(schema.parse(summary)).toMatchObject({ liveness });
    for (const change of invalid)
      expect(schema.safeParse({ ...summary, liveness: { ...liveness, ...change } }).success).toBe(false);
  }
  for (const schema of [sessionItemsPageDtoSchema, publishedSessionSchema('SessionItemsPageDto')]) {
    expect(schema.parse(page)).toMatchObject(activity);
    for (const change of invalid)
      expect(schema.safeParse({ ...page, ...change }).success).toBe(false);
  }
});

it('matches published MCP health status and required nullable fields', () => {
  const published = publishedSessionSchema('SessionItemsPageDto');
  const { mcpHealth: healthy, ...page } = hostPayloads.page;
  expect(healthy).toBeNull();
  expect(openapi.components.schemas.SessionMcpHealthDto.properties.status.enum).toEqual(['failed', 'unconnected']);

  for (const schema of [sessionItemsPageDtoSchema, published]) {
    for (const mcpHealth of [healthy, ...Object.values(hostPayloads.mcpHealth)])
      expect(schema.parse({ ...page, mcpHealth })).toMatchObject({ mcpHealth });

    expect(schema.safeParse(page).success).toBe(false);
    for (const mcpHealth of [{ status: 'ready', error: null }, { status: 'unconnected' }, { error: null }])
      expect(schema.safeParse({ ...page, mcpHealth }).success).toBe(false);
  }
});

it('matches the published author contract for queued messages', () => {
  const message = { id: 'queued', text: 'Update', queuedAtMs: 1, state: 'waiting' };
  const peer = { sessionId: 'peer', trackId: 'other', sessionTitle: 'Reviewer', trackTitle: 'Release', isLead: false };
  const pageWith = (author: unknown) => ({ ...hostPayloads.page, queuedMessages: [message, { ...message, author }] });
  for (const schema of [sessionItemsPageDtoSchema, publishedSessionSchema('SessionItemsPageDto')]) {
    for (const author of [peer, { sessionId: 'deleted' }, { sessionId: 'peer', trackId: null, sessionTitle: null, trackTitle: null }, null])
      expect(schema.parse(pageWith(author))).toMatchObject({ queuedMessages: [message, { author }] });
    for (const author of [{}, { sessionId: 42 }, { ...peer, trackId: 1 }, { ...peer, sessionTitle: false },
      { ...peer, trackTitle: [] }, { ...peer, isLead: 'true' }])
      expect(schema.safeParse(pageWith(author)).success).toBe(false);
  }
});

describe('session image attachment contract', () => {
  const id = `${'a'.repeat(64)}.png`;
  const attachment = Object.freeze({ id, contentType: 'image/png', size: MAX_ATTACHMENT_BYTES, url: `/api/v1/tracks/trk_image/media/${id}` });
  const pageWith = (image: unknown) => ({
    ...hostPayloads.page,
    attachmentsSupported: true,
    items: [{ id: 1, sessionId: 'session', turnId: null, kind: 'user', createdAtMs: 1,
      payload: { content: '', requestKey: 'key', attachments: [image] } }],
    queuedMessages: [{ id: 'queued', text: '', queuedAtMs: 1, state: 'waiting', attachments: [image] }],
  });

  it('decodes matching canonical metadata in history and in the waiting queue', () => {
    const page = sessionItemsPageDtoSchema.parse(pageWith(attachment));
    expect(page.items[0].payload).toMatchObject({ requestKey: 'key', attachments: [attachment] });
    expect(page.queuedMessages?.[0].attachments).toEqual([attachment]);
    expect(page.attachmentsSupported).toBe(true);
  });

  it.each([
    ['upper-case hash', { id: `${'A'.repeat(64)}.png` }],
    ['invalid extension', { id: `${'a'.repeat(64)}.jpeg` }],
    ['SVG', { contentType: 'image/svg+xml' }],
    ['MIME/extension mismatch', { contentType: 'image/jpeg' }],
    ['zero bytes', { size: 0 }],
    ['fractional bytes', { size: 1.5 }],
    ['over the limit', { size: MAX_ATTACHMENT_BYTES + 1 }],
    ['off-origin URL', { url: `https://example.org${attachment.url}` }],
    ['different file', { url: attachment.url.replace(id, `${'b'.repeat(64)}.png`) }],
    ['relative traversal', { url: attachment.url.replace('trk_image', '..') }],
  ])('rejects %s in history and queued attachments', (_label, changes) => {
    const parsed = sessionItemsPageDtoSchema.safeParse(pageWith({ ...attachment, ...changes }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect([...new Set(parsed.error.issues.map(issue => issue.path[0]))]).toEqual(['items', 'queuedMessages']);
  });
});


it('uses the dedicated Host multipart message payload and requires the idempotency header', () => {
  const post = openapi.paths['/api/v1/sessions/{sessionId}/messages'].post;
  const multipart = post.requestBody.content['multipart/form-data'];
  expect(multipart['x-required-headers']).toEqual(['Idempotency-Key']);
  expect(multipart.schema.properties.payload.contentSchema.$ref).toBe('#/components/schemas/MultipartMessagePayload');
  const hostFields = Object.keys(openapi.components.schemas.MultipartMessagePayload.properties).sort();
  expect(Object.keys(multipartMessagePayloadSchema.shape).sort()).toEqual(hostFields);
  expect(multipartMessagePayloadSchema.safeParse({ content: '', mode: 'queue', expectedEpoch: 3 }).success).toBe(true);
  expect(multipartMessagePayloadSchema.safeParse({ content: '', messageId: 'queued' }).success).toBe(false);
  expect(multipartMessagePayloadSchema.safeParse({ content: '', requestKey: 'body-key' }).success).toBe(false);
});

it('decodes each supported extension and MIME pair within the Host attachment schema', () => {
  const fields = openapi.components.schemas.MessageAttachmentDto.properties;
  const formats = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  expect(fields.contentType.enum).toEqual(Object.values(formats));
  expect(fields.size).toMatchObject({ minimum: 1, maximum: MAX_ATTACHMENT_BYTES });
  for (const [extension, contentType] of Object.entries(formats)) {
    const id = `${'a'.repeat(64)}.${extension}`;
    const image = { id, contentType, size: fields.size.maximum, url: `/api/v1/tracks/track/media/${id}` };
    expect(id).toMatch(new RegExp(fields.id.pattern));
    expect(image.url).toMatch(new RegExp(fields.url.pattern));
    expect(messageAttachmentDtoSchema.parse(image)).toEqual(image);
    const otherType = fields.contentType.enum.find(mime => mime !== contentType);
    expect(messageAttachmentDtoSchema.safeParse({ ...image, contentType: otherType }).success).toBe(false);
  }
});
