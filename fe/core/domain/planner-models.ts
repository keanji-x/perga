import { PLANNER_MODELS, type PlannerModel, type SettingsSnapshot } from '../api/schemas.js';
import type { ModelCatalog } from './conversation-models.js';

// Match the Kernel's ordinal ordering regardless of the browser locale.
function ordinal(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Absent on older Hosts. Never replace another route's preferences with a guessed empty list. */
export function plannerModels(settings: SettingsSnapshot | undefined, targetId: string) {
  const choices = settings?.values[PLANNER_MODELS];
  if (settings === undefined || !Array.isArray(choices)) return undefined;
  const matches = (choice: PlannerModel, provider: string) =>
    choice.targetId === targetId && choice.provider === provider;
  return {
    get(provider: string) {
      return choices.find(choice => matches(choice, provider))?.model ?? null;
    },
    change(provider: string, model: string | null) {
      const value = choices.filter(choice => !matches(choice, provider));
      if (model !== null) value.push({ targetId, provider, model });
      value.sort((a, b) => ordinal(a.targetId, b.targetId) || ordinal(a.provider, b.provider));
      return { expectedRev: settings.rev, key: PLANNER_MODELS, value };
    },
  };
}

/** The Kernel applies a matching Host override only when the manual create request omits model. */
export function launchCatalog(settings: SettingsSnapshot | undefined, provider: string, catalog: ModelCatalog | null) {
  if (catalog === null) return null;
  // The installation's reported default could be superseded by a Host override.
  if (!settings) return {
    ...catalog,
    default_source: 'unknown' as const,
    default: { model: null, reasoning_effort: null, supported_reasoning_efforts: null },
  };
  const host = settings.hostDefaultModel;
  if (host?.provider !== provider) return catalog;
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
