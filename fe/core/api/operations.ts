import { flowNodeControlResultSchema, type FlowNodeControlResult } from '../domain/report-flow.js';
import type { FlowNodeControlRequest, PatchSettingsRequestDto } from './generated/wire.js';
import { settingsSnapshotDtoSchema, type SettingsSnapshot } from './schemas.js';
import type { ApiOperation } from './types.js';

const SETTINGS_PATH = '/api/v1/settings';

export function getSettings(): ApiOperation<SettingsSnapshot> {
  return { method: 'GET', path: SETTINGS_PATH, responseSchema: settingsSnapshotDtoSchema, expectedStatuses: [200] };
}

export function patchSettings(body: PatchSettingsRequestDto): ApiOperation<SettingsSnapshot> {
  return { method: 'PATCH', path: SETTINGS_PATH, body, responseSchema: settingsSnapshotDtoSchema, expectedStatuses: [200] };
}

export function controlFlowNode(trackId: string, nodeId: string): ApiOperation<FlowNodeControlResult> {
  const body: FlowNodeControlRequest = { action: 'probe' };
  return {
    method: 'POST',
    path: `/api/v1/tracks/${encodeURIComponent(trackId)}/flow/nodes/${encodeURIComponent(nodeId)}/control`,
    body,
    responseSchema: flowNodeControlResultSchema,
    expectedStatuses: [200],
  };
}
