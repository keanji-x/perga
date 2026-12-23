import { expect, it } from 'vitest';
import { getSettings, patchSettings } from '../api/operations.js';
import { PLANNER_MODELS } from '../api/schemas.js';
import { plannerModels } from './planner-models.js';

it('validates model defaults at both settings boundaries and allows Hosts without the field', () => {
  const snapshot = { rev: 4, sections: [], fields: [], values: {} };
  for (const operation of [getSettings(), patchSettings({ expectedRev: 3, patch: {} })]) {
    expect(plannerModels(operation.responseSchema.parse(snapshot), 'local')).toBeUndefined();
    const values = { [PLANNER_MODELS]: [{ targetId: 'local', provider: 'codex' }] };
    expect(operation.responseSchema.safeParse({ ...snapshot, values }).success).toBe(false);
  }
});

it('updates and removes one route in ordinal order without mutating the cached snapshot', () => {
  const remote = { targetId: 'remote', provider: 'codex', model: 'remote' };
  const local = { targetId: 'local', provider: 'codex', model: 'local' };
  const account = { ...local, provider: 'codex@work' };
  const choices = [remote, account, local];
  const snapshot = getSettings().responseSchema.parse({
    rev: 4, sections: [], fields: [], values: { [PLANNER_MODELS]: choices },
  });
  const models = plannerModels(snapshot, 'local');
  expect(models?.change('codex', 'new').value).toEqual([{ ...local, model: 'new' }, account, remote]);
  expect(models?.change('codex', null).value).toEqual([account, remote]);
  expect(snapshot.values[PLANNER_MODELS]).toEqual(choices);
});
