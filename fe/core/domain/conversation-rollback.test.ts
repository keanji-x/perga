import { expect, it } from 'vitest';
import type { SessionTurnDto } from '../api/perga-v1.js';
import { recoverSessionOperation } from './conversation-commands.js';
import { buildConversationTranscript, conversationRunOperation, conversationUndoTargets, foldRolledBackTurns,
  sessionItemsPageDtoToConversationPage } from './conversation-display.js';

function run() {
  return conversationRunOperation('s').responseSchema.parse({
    session: { id: 's', trackId: 'track', provider: 'claude', epoch: 4, contextUsage: null, createdAtMs: 1, updatedAtMs: 2 },
    state: 'idle', readonlyReason: null, canReopen: false, workerPaused: false, unknownDetail: null, mcpHealth: null,
    attachmentsSupported: false, capabilities: { models: [], permissionModes: [], supportsRollback: true,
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

it('resets before the first user turn and never offers Undo on a synthetic compact command', () => {
  expect(conversationUndoTargets(run(), [turn(1, { hasForkAnchor: false }), turn(2)]).size).toBe(0);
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

it('never jumps a missing anchor, failed turn or a page gap to undo a message', () => {
  const targets = conversationUndoTargets(run(), [turn(2), turn(3, { hasForkAnchor: false }), turn(4),
    turn(5, { status: 'failed' }), turn(6), turn(8)]);
  expect([...targets.keys()]).toEqual([30]);
});

it('keeps a rollback boundary visible while a superseded prompt and response are folded', () => {
  const page = sessionItemsPageDtoToConversationPage('s', { ...run(), turns: [turn(2, { supersededByEpoch: 4 })], items: [
    { id: 1, sessionId: 's', turnId: 't2', kind: 'user', payload: { content: 'Ask' }, createdAtMs: 1 },
    { id: 2, sessionId: 's', turnId: 't2', kind: 'assistant_text', payload: { text: 'Answer' }, createdAtMs: 2 },
    { id: 3, sessionId: 's', turnId: null, kind: 'epoch_boundary', payload: { epoch: 4, reason: 'rollback' }, createdAtMs: 3 },
  ] }, null);
  const entries = buildConversationTranscript(page.items, null);
  const collapsed = foldRolledBackTurns(entries, page.turns, new Map());
  expect(collapsed).toMatchObject([{ text: 'Rolled back · Turn 2' }, { text: 'Context rolled back · Epoch 4' }]);
  expect(foldRolledBackTurns(entries, page.turns, new Map([[collapsed[0].id, true]])).slice(1)).toEqual(entries);
});
