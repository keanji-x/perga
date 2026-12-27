import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryKeys } from '../providers/query-keys.ts';
import { createReadReceiptsKernel } from '../providers/read-receipts-fixture.tsx';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureTrack } from './session-contract-fixture.ts';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

const areaPath = '/area/project-area';
const trackPath = '/api/v1/tracks/plan';

function renderArea({ closed = false, refuseFirst = false, holdClose = false } = {}) {
  let releaseClose!: () => void;
  const pending = new Promise<void>(resolve => { releaseClose = resolve; });
  const areaId = 'project-area';
  let plan = fixtureTrack('plan', { areaId, title: 'Release plan', updatedAtMs: Date.now(), closedAtMs: closed ? Date.now() : null });
  const notes = fixtureTrack('notes', { areaId, title: 'Design notes', updatedAtMs: Date.now() - 3600000 });
  let removed = false;
  const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
  const { router, requests, client } = renderDailyFixture({ initial: areaPath, reply: async request => {
    if (request.path === '/api/v1/areas/project-area/tracks?includeClosed=true') return ok(removed ? [notes] : [plan, notes]);
    if (request.path !== trackPath || (request.method !== 'PATCH' && request.method !== 'DELETE')) return undefined;
    if (refuseFirst) {
      refuseFirst = false;
      return { status: 403, statusText: 'Forbidden', body: { error: 'Track change refused.' } };
    }
    if (request.method === 'DELETE') {
      removed = true;
      return { status: 204, statusText: 'No Content', body: undefined };
    }
    if (holdClose) await pending;
    plan = { ...plan, closedAtMs: Date.now() };
    return ok(plan);
  } });
  return {
    router, releaseClose,
    removeFromArea: () => {
      removed = true;
      return client.invalidateQueries({ queryKey: queryKeys.tracksInArea(areaId) });
    },
    writes: () => requests.filter(request => request.method === 'PATCH' || request.method === 'DELETE'),
  };
}

it('switches the Area menu action and count without opening the Track', async () => {
  await page.viewport(390, 844);
  const receipts = createReadReceiptsKernel({ receipts: [
    { kind: 'track', targetId: 'project', manualUnread: true, readThroughMs: 0 },
  ] });
  const { router } = renderDailyFixture({ initial: areaPath, receipts });
  const actions = page.getByRole('button', { name: 'Actions for track Project evidence' });
  const count = page.getByText('1 open track · 1 unread', { exact: true });
  await expect.element(count).toBeVisible();
  await actions.click();
  await page.getByRole('menuitem', { name: 'Mark as read' }).click();
  await expect.element(page.getByText('1 open track', { exact: true })).toBeVisible();
  await actions.click();
  await page.getByRole('menuitem', { name: 'Mark as unread' }).click();
  await expect.element(count).toBeVisible();
  expect(receipts.posts().map(request => request.path)).toEqual([
    '/api/v1/read-receipts/track/project/read', '/api/v1/read-receipts/track/project/unread',
  ]);
  expect(router.state.location.pathname).toBe(areaPath);
});

it('retries Close in place and moves just the selected Track to the closed section', async () => {
  await page.viewport(390, 844);
  const { router, writes } = renderArea({ refuseFirst: true });
  const actions = page.getByRole('button', { name: 'Actions for track Release plan' });
  const close = page.getByRole('menuitem', { name: 'Close', exact: true });
  await actions.click();
  await close.click();
  await expect.element(page.getByText('Track change refused.')).toBeVisible();
  (await actions.findElement()).focus();
  await userEvent.keyboard('{Enter}');
  (await close.findElement()).focus();
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText('1 open track', { exact: true })).toBeVisible();
  await expect.poll(() => document.activeElement?.hasAttribute('data-nc-area-scroll')).toBe(true);
  await expect.element(page.getByRole('button', { name: /^Design notes/ })).toBeVisible();
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  const closed = page.getByRole('region', { name: 'Closed tracks' });
  await closed.getByRole('button', { name: 'Actions for track Release plan' }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Delete track' })).toBeVisible();
  expect(close.query()).toBeNull();
  const patch = { method: 'PATCH', path: trackPath, body: { closed: true } };
  expect(writes().map(({ method, path, body }) => ({ method, path, body }))).toEqual([patch, patch]);
  expect(router.state.location.pathname).toBe(areaPath);
});

it('sends only one Close while a request is pending', async () => {
  await page.viewport(390, 844);
  const { releaseClose, writes } = renderArea({ holdClose: true });
  for (let i = 0; i < 2; i++) {
    await page.getByRole('button', { name: 'Actions for track Release plan' }).click();
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
  }
  releaseClose();
  await expect.element(page.getByText('1 open track', { exact: true })).toBeVisible();
  expect(writes()).toHaveLength(1);
});

it('cancels deletion without opening the Track or sending a write', async () => {
  await page.viewport(390, 844);
  const { router, writes } = renderArea();
  const actions = page.getByRole('button', { name: 'Actions for track Release plan' });
  await actions.click();
  await page.getByRole('menuitem', { name: 'Delete track' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await expect.element(actions).toBeVisible();
  expect(router.state.location.pathname).toBe(areaPath);
  expect(writes()).toEqual([]);
});

it('blocks a stale confirmation if the selected Track leaves this Area', async () => {
  await page.viewport(390, 844);
  const { removeFromArea, writes } = renderArea();
  await page.getByRole('button', { name: 'Actions for track Release plan' }).click();
  await page.getByRole('menuitem', { name: 'Delete track' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete this track?' });
  await expect.element(dialog.getByText('Release plan')).toBeVisible();
  await removeFromArea();
  await expect.element(dialog.getByRole('button', { name: 'Delete track' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(writes()).toEqual([]);
});

it.each([false, true])('confirms deletion in the Area and keeps the target on refusal (closed=%s)', async closed => {
  await page.viewport(320, 640);
  const { router, writes } = renderArea({ closed, refuseFirst: true });
  if (closed) await page.getByRole('button', { name: 'Show', exact: true }).click();
  const actions = page.getByRole('button', { name: 'Actions for track Release plan' });
  const request = page.getByRole('menuitem', { name: 'Delete track' });
  await actions.click();
  await request.click();
  const dialog = page.getByRole('dialog', { name: 'Delete this track?' });
  await expect.element(dialog.getByText('Release plan')).toBeVisible();
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toHaveFocus();
  expect(writes()).toEqual([]);
  const confirm = dialog.getByRole('button', { name: 'Delete track' });
  await confirm.click();
  await expect.element(dialog.getByText('Track change refused.')).toBeVisible();
  (await confirm.findElement()).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(actions).not.toBeInTheDocument();
  await expect.poll(() => document.activeElement?.hasAttribute('data-nc-area-scroll')).toBe(true);
  await expect.element(page.getByRole('button', { name: /^Design notes/ })).toBeVisible();
  const deletion = { method: 'DELETE', path: trackPath };
  expect(writes()).toMatchObject([deletion, deletion]);
  expect(router.state.location.pathname).toBe(areaPath);
});
