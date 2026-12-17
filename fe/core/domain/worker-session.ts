import { toolProgressSchema, type ToolProgress, type SessionActivity, type SessionCapabilities } from '../api/perga-v1.js';
import type { ModelCatalog } from './conversation-models.js';

/** A task-bound provider can declare a different model catalog from the installation. */
export function sessionModelCatalog(config: SessionCapabilities): ModelCatalog | null {
  const efforts = (choices: readonly string[]) => choices.map(reasoning_effort => ({ reasoning_effort, description: null }));
  const defaultModel = config.defaultModel ?? null;
  const models = config.models ?? [];
  return {
    models: models.map(model => ({
      id: model.id, model: model.id, display_name: model.name, description: '', resolved_model: null, is_default: model.id === defaultModel,
      supported_reasoning_efforts: efforts(model.reasoningEfforts),
      default_reasoning_effort: model.id === defaultModel || models.length === 0
        ? config.defaultReasoningEffort ?? null : model.defaultReasoningEffort ?? null,
    })),
    default: {
      model: defaultModel, reasoning_effort: config.defaultReasoningEffort ?? null,
      supported_reasoning_efforts: efforts(models.find(model => model.id === defaultModel)?.reasoningEfforts ?? []),
    },
    default_source: defaultModel === null ? 'unknown' : 'config_read',
    source: 'live',
    fetched_at_ms: null,
  };
}

export type WorkerTool = Readonly<{
  segment?: number; callId: string; name: string | null; phase: string; isError: boolean; args: unknown; output: string | null; atMs: number;
}>;

/** A segment identifies the start within this turn. Older progress only carries a call ID. */
export function toolProgressKey(tool: ToolProgress) {
  return tool.segment ?? tool.callId;
}

/** A late start can fill in missing arguments, but cannot reopen a completed tool. */
export function mergeToolProgress(prior: WorkerTool | undefined, update: ToolProgress, atMs: number): WorkerTool {
  return {
    callId: update.callId,
    segment: update.segment ?? prior?.segment,
    name: update.name ?? prior?.name ?? null,
    phase: prior?.phase === 'completed' ? prior.phase : update.phase,
    isError: update.isError === true || prior?.isError === true,
    args: update.args ?? prior?.args ?? null,
    output: update.output ?? prior?.output ?? null,
    atMs: prior?.atMs ?? atMs,
  };
}

export function workerToolActivity(events: SessionActivity['events'], streamed: readonly WorkerTool[] = []) {
  const tools = new Map<string | number, WorkerTool>();
  function add(update: ToolProgress, atMs: number) {
    const key = toolProgressKey(update);
    tools.set(key, mergeToolProgress(tools.get(key), update, atMs));
  }
  for (const event of events) {
    if (event.kind !== 'session.tool_progress') continue;
    const parsed = toolProgressSchema.safeParse(event.payload);
    if (parsed.success) add(parsed.data, event.createdAtMs);
  }
  for (const tool of streamed) add(tool, tool.atMs);
  return tools;
}
