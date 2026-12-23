import type { SettingsSnapshotDto } from '../api/generated/wire.js';
import { PLANNER_MODELS, plannerModelsSchema, type PlannerModel } from '../api/schemas.js';
import type { ModelCatalog } from './conversation-models.js';

/** Absent on older Hosts. Never replace another route's preferences with a guessed empty list. */
export function plannerModels(settings: SettingsSnapshotDto | undefined, targetId: string) {
  const choices = plannerModelsSchema.optional().parse(settings?.values[PLANNER_MODELS]);
  if (choices === undefined || settings === undefined) return undefined;
  const matches = (choice: PlannerModel, provider: string) =>
    choice.targetId === targetId && choice.provider === provider;
  return {
    get(provider: string) {
      return choices.find(choice => matches(choice, provider))?.model ?? null;
    },
    change(provider: string, model: string | null) {
      const value = choices.filter(choice => !matches(choice, provider));
      if (model !== null) value.push({ targetId, provider, model });
      return { expectedRev: settings.rev, key: PLANNER_MODELS, value };
    },
  };
}

/** The Kernel applies a matching Host override only when the manual create request omits model. */
export function launchCatalog(settings: SettingsSnapshotDto | undefined, provider: string, catalog: ModelCatalog | null) {
  const host = settings?.hostDefaultModel;
  if (host?.provider !== provider || catalog === null) return catalog;
  const entry = catalog.models.find(model => model.model === host.model);
  return {
    ...catalog,
    default_source: 'host' as const,
    default: {
      model: host.model,
      reasoning_effort: entry?.default_reasoning_effort ?? null,
      supported_reasoning_efforts: entry?.supported_reasoning_efforts ?? null,
    },
  };
}
