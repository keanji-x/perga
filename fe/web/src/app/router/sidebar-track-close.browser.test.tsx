import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryKeys } from '../providers/query-keys.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureTrack } from './session-contract-fixture.ts';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

function renderSidebar({ rejectFirst = false, attention = false } = {}) {
  let project = fixtureTrack('project', { areaId: 'project-area', title: 'Project evidence' });
  const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
  const fixture = renderDailyFixture({ initial: '/track/daily', reply: (request) => {
    if (request.path === '/api/v1/areas/project-area/tracks?includeClosed=true') return ok([project]);
    if (request.path.startsWith('/api/v1/overlays?')) {
      return ok({ tracks: attention ? [{ trackId: project.id, areaId: project.areaId, openAskCount: 1 }] : [] });
    }
    if (request.method !== 'PATCH' || request.path !== '/api/v1/tracks/project') return undefined;
    if (rejectFirst) {
      rejectFirst = false;
      return { status: 403, statusText: 'Forbidden', body: { error: 'Closing this Track was refused.' } };
    }
    project = { ...project, closedAtMs: 3 };
    return ok(project);
  } });
  return {
    router: fixture.router,
    clearActivity: () => {
      attention = false;
      return fixture.client.invalidateQueries({ queryKey: queryKeys.overlaysByKind('track') });
    },
    patches: () => fixture.requests.filter(request => request.method === 'PATCH')
      .map(({ path, body }) => ({ path, body })),
  };
}

async function openProjectActions(scope = page.getByRole('group', { name: 'area Project' })) {
  const trigger = scope.getByRole('button', { name: 'Actions for track Project evidence' });
  (await trigger.findElement()).focus();
  await userEvent.keyboard('{Enter}');
}

const patch = { path: '/api/v1/tracks/project', body: { closed: true } };

it('closes another Track from the sidebar while leaving the current page open', async () => {
  await page.viewport(1280, 800);
  const { router, patches } = renderSidebar();
  const row = page.getByRole('button', { name: /^Track Project evidence/ });
  await openProjectActions();
  (await page.getByRole('menuitem', { name: 'Close', exact: true }).findElement()).focus();
  await userEvent.keyboard('{Enter}');

  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Collapse area Project' })).toHaveFocus();
  expect(patches()).toEqual([patch]);
  expect(router.state.location.pathname).toBe('/track/daily');

  await page.getByRole('button', { name: 'Area actions for Project' }).click();
  await page.getByRole('menuitem', { name: 'Show closed' }).click();
  await expect.element(row).toHaveAccessibleName('Track Project evidence, closed');
  await openProjectActions();
  await expect.element(page.getByRole('menuitem', { name: 'Delete track' })).toBeVisible();
  await expect.element(page.getByRole('menuitem', { name: 'Close', exact: true })).not.toBeInTheDocument();
});

it('keeps the sidebar Track available to retry when closing is refused', async () => {
  await page.viewport(1280, 800);
  const { patches } = renderSidebar({ rejectFirst: true });
  const row = page.getByRole('button', { name: /^Track Project evidence/ });
  const close = page.getByRole('menuitem', { name: 'Close', exact: true });

  await openProjectActions();
  await close.click();
  await expect.element(page.getByText('Closing this Track was refused.', { exact: true })).toBeVisible();
  await expect.element(row).toBeVisible();

  await openProjectActions();
  await close.click();
  await expect.element(row).not.toBeInTheDocument();
  expect(patches()).toEqual([patch, patch]);
});

it('keeps keyboard focus in the sidebar when Focus activity clears after the Track closes', async () => {
  await page.viewport(1280, 800);
  const { clearActivity } = renderSidebar({ attention: true });
  const focus = page.getByRole('group', { name: 'Focus', exact: true });
  await openProjectActions(focus);
  (await page.getByRole('menuitem', { name: 'Close', exact: true }).findElement()).focus();
  await userEvent.keyboard('{Enter}');

  await expect.element(focus.getByRole('button', { name: /^Track Project evidence.*closed/ })).toBeVisible();
  await clearActivity();
  await expect.element(focus).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Collapse area Project' })).toHaveFocus();
});

it('keeps focus on the row menu when the Area shows closed Tracks', async () => {
  await page.viewport(1280, 800);
  renderSidebar();
  await page.getByRole('button', { name: 'Area actions for Project' }).click();
  await page.getByRole('menuitem', { name: 'Show closed' }).click();
  await openProjectActions();
  (await page.getByRole('menuitem', { name: 'Close', exact: true }).findElement()).focus();
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByRole('button', { name: 'Track Project evidence, closed' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Actions for track Project evidence' })).toHaveFocus();
});
