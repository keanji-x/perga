import { expect, it } from 'vitest';
import type { SessionTurnDto } from '../api/perga-v1.js';
import { recoverSessionOperation } from './conversation-commands.js';
import { buildConversationTranscript, conversationRunOperation, conversationUndoTargets, hideRolledBackTurns,
  sessionItemsPageDtoToConversationPage } from './conversation-display.js';

function run() {
  return conversationRunOperation('s').responseSchema.parse({
    session: { id: 's', trackId: 'track', provider: 'claude', nativeThreadId: 'thr_1', epoch: 4, contextUsage: null, createdAtMs: 1, updatedAtMs: 2 },
    state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, unknownDetail: null, mcpHealth: null,
    attachmentsSupported: false, capabilities: { models: [], permissionModes: [], supportsRollback: true, rollbackFloorTurnIndex: 0, rollbackStartsEmpty: true,
      supportsNativeSteer: false, supportsSessionResume: true, supportsCompact: false },
  });
}

function turn(turnIndex: number, overrides: Partial<SessionTurnDto> = {}): SessionTurnDto {
  return { id: 't' + turnIndex, sessionId: 's', turnIndex, epoch: 1, status: 'completed', triggerKind: 'user',
    startedAtMs: 1, userItemId: turnIndex * 10, hasForkAnchor: true, supersededByEpoch: null, ...overrides };
}

it('binds both undo operations to the observed epoch and validates the session identity', () => {
  const operation = recoverSessionOperation('s /', { action: 'rollback', turnId: 't1', expectedEpoch: 4 });
  expect(operation).toMatchObject({ method: 'POST', path: '/api/v1/sessions/s%20%2F/control' });
  expect(operation.body).toEqual({ action: 'rollback', turnId: 't1', expectedEpoch: 4 });
  expect(operation.responseSchema.safeParse(run().session).success).toBe(false);
  expect(recoverSessionOperation('s', 'reset_context').body).toEqual({ action: 'reset_context' });
});

it('requires explicit support and a writable idle session outside recovery', () => {
  const page = run();
  const recovering = { recovering: true, reason: 'stream_lost', detail: '', lastError: null, canReconnect: true, canResetContext: true };
  for (const patch of [{ capabilities: null }, { capabilities: { ...page.capabilities!, supportsRollback: false } },
    { readonlyReason: 'archived' }, { state: 'running' }, { state: 'compacting' }, { unknownDetail: recovering }] as const) {
    expect(conversationUndoTargets({ ...page, ...patch }, [turn(1), turn(2)]).size).toBe(0);
  }
});

it('never skips an unanchored turn or offers Undo on a synthetic compact command', () => {
  const fresh = conversationUndoTargets(run(), [
    turn(1, { hasForkAnchor: false }), turn(2, { triggerKind: 'system', hasForkAnchor: false }), turn(3), turn(4),
  ]);
  expect([...fresh]).toEqual([
    [40, { action: 'rollback', turnId: 't3', expectedEpoch: 4 }],
  ]);
  expect(conversationUndoTargets(run(), [turn(2, { hasForkAnchor: false }), turn(3)]).size).toBe(0);
  const targets = conversationUndoTargets(run(), [turn(1), turn(2, { triggerKind: 'system' })]);
  expect([...targets]).toEqual([[10, { action: 'reset_context', turnId: 't1', expectedEpoch: 4 }]]);
});

it('uses only the immediate active predecessor across stacked rollbacks, even across epochs', () => {
  const targets = conversationUndoTargets(run(), [
    turn(5, { epoch: 4 }), turn(1, { supersededByEpoch: 2 }), turn(2, { epoch: 2 }),
    turn(3, { supersededByEpoch: 3 }), turn(4, { supersededByEpoch: 4 }),
  ]);
  expect([...targets]).toEqual([
    [20, { action: 'reset_context', turnId: 't2', expectedEpoch: 4 }],
    [50, { action: 'rollback', turnId: 't2', expectedEpoch: 4 }],
  ]);
});

it.each(['failed', 'interrupted'] as const)('starts the lineage at turn one only in the current epoch when its status is %s', status => {
  const first = turn(1, { status, epoch: 4, hasForkAnchor: false });
  expect([...conversationUndoTargets(run(), [first, turn(2, { epoch: 4 })])]).toEqual([
    [10, { action: 'reset_context', turnId: 't1', expectedEpoch: 4 }],
  ]);
  expect(conversationUndoTargets(run(), [{ ...first, epoch: 3 }, turn(2, { epoch: 4 })]).size).toBe(0);
});

it.each(['failed', 'interrupted'] as const)('offers Undo on turn two but not turn three when turn two is %s', status => {
  const targets = conversationUndoTargets(run(), [
    turn(1), turn(2, { status, epoch: 4, hasForkAnchor: false }), turn(3, { epoch: 4 }),
  ]);
  expect([...targets]).toEqual([
    [10, { action: 'reset_context', turnId: 't1', expectedEpoch: 4 }],
    [20, { action: 'rollback', turnId: 't1', expectedEpoch: 4 }],
  ]);
});

it('invalidates cached anchors across pages on compact and requires a thread to fork', () => {
  const page = run();
  const turns = [turn(1), turn(2), turn(3), turn(4)];
  const capabilities = { ...page.capabilities!, rollbackFloorTurnIndex: 2, rollbackStartsEmpty: false };
  expect([...conversationUndoTargets({ ...page, capabilities }, turns).keys()]).toEqual([40]);
  for (const nativeThreadId of [null, '  ']) {
    expect([...conversationUndoTargets({ ...page, session: { ...page.session, nativeThreadId } }, turns).keys()]).toEqual([10]);
  }
});

it('never jumps a missing anchor, running turn or a page gap to undo a message', () => {
  const targets = conversationUndoTargets(run(), [turn(2), turn(3, { hasForkAnchor: false }), turn(4),
    turn(5, { status: 'running', hasForkAnchor: false }), turn(6), turn(8)]);
  expect([...targets.keys()]).toEqual([30]);
});

it('hides superseded prompts, replies, activities and outcomes without hiding active history', () => {
  const page = sessionItemsPageDtoToConversationPage('s', { ...run(), turns: [turn(2, { supersededByEpoch: 4 })], items: [
    { id: 1, sessionId: 's', turnId: 't2', kind: 'user', payload: { content: 'Ask' }, createdAtMs: 1 },
    { id: 2, sessionId: 's', turnId: 't2', kind: 'assistant_text', payload: { text: 'Answer' }, createdAtMs: 2 },
    { id: 3, sessionId: 's', turnId: 't2', kind: 'thinking', payload: { text: 'Thought' }, createdAtMs: 3 },
    { id: 4, sessionId: 's', turnId: 't2', kind: 'turn_outcome', payload: { status: 'completed' }, createdAtMs: 4 },
    { id: 5, sessionId: 's', turnId: 't3', kind: 'user', payload: { content: 'New prompt' }, createdAtMs: 5 },
  ] }, null);
  const entries = buildConversationTranscript(page.items, null);
  expect(entries.map(entry => entry.author)).toEqual(['human', 'agent', 'activity', 'turn', 'human']);
  expect(hideRolledBackTurns(entries, page.turns)).toEqual([entries[4]]);
});
