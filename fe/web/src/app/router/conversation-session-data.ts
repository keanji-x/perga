import type { AgentSessionDto,  SessionItemDto, SessionItemsPageDto, SessionTurnDto } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportResponse } from '../../../../core/api/types.ts';

export const sessionReply = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });

export function sessionItem(sessionId: string, id: number, text: string, kind = 'assistant_text', turnId = 'turn-1'): SessionItemDto {
  return { id, sessionId, turnId, kind, payload: kind === 'user' ? { content: text, inputId: `input-${id}` } : { text }, createdAtMs: id };
}

export function sessionTurn(sessionId: string, id = 'turn-1', status = 'running'): SessionTurnDto {
  return { id, sessionId, turnIndex: 1, epoch: 1, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user', status, startedAtMs: Date.now(), completedAtMs: null };
}

export function sessionInput(sessionId: string, inputId = 'input-2') {
  return { sessionId, messageId: inputId, turnId: 'turn-1', delivery: 'accepted', replay: false };
}

export function sessionPage(session: AgentSessionDto, items: SessionItemDto[] = [], activeTurn: SessionTurnDto | null = null,
  state: SessionItemsPageDto['state'] = activeTurn?.status === 'running' ? 'running' : 'idle', attachmentsSupported = false): SessionItemsPageDto {
  return { session, items, activeTurn, state, attachmentsSupported, readonlyReason: session.archivedAtMs != null ? 'archived' : null,
    capabilities: { models: [], defaultModel: null, defaultReasoningEffort: null, permissionModes: [], supportsRollback: false, rollbackFloorTurnIndex: 0, rollbackStartsEmpty: true, supportsNativeSteer: true, supportsSessionResume: true, supportsCompact: true },
    canReopen: session.archivedAtMs != null, workerPaused: false, lastTurn: activeTurn, unknownDetail: null, mcpHealth: null };
}
