import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { sessionPage } from './conversation-session-data.ts';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

afterEach(cleanup);

function renderActivityTrack() {
  const track = fixtureTrack('project', { areaId: 'project-area', leadSessionId: 'primary' });
  const primary = fixtureSession('primary', track.id, { isLead: true, title: 'Project conversation' });
  const reviewer = fixtureSession('reviewer', track.id, { title: 'Reviewer' });
  const runner = fixtureSession('runner', track.id, { title: 'Build worker', status: 'compacting' });
  const sessions = [primary, reviewer, runner];
  const approval = {
    id: 'approve-review', executionId: 'execution', sessionId: reviewer.id, title: 'Approve the review?',
    options: [{ id: 'approve', label: 'Approve', isApproval: true }], createdAtMs: 1,
  };
  const snapshot = { ...fixtureSnapshot(track, sessions, fixtureReport('# Project report')), pendingApprovals: [approval],
    tasks: [
      { id: 'ci', blockId: 'flow:ci', taskKey: 'ci', trackId: track.id, kind: 'flow_watch',
        status: 'running', createdAtMs: 1, updatedAtMs: 2 },
      { id: 'build', blockId: 'flow:build', taskKey: 'build', trackId: track.id, kind: 'command',
        status: 'running', createdAtMs: 1, updatedAtMs: 2 },
    ],
  };
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => {
    if (path === '/api/v1/tracks/project') return { status: 200, statusText: 'OK', body: snapshot };
    const session = sessions.find(row => path.startsWith(`/api/v1/sessions/${row.id}/items?`));
    if (session !== undefined) return { status: 200, statusText: 'OK', body: {
      ...sessionPage(session), pendingInteractions: session.id === reviewer.id
        ? [{ ...approval, kind: 'approval', canRespond: true }] : [],
    } };
    return undefined;
  } });
}

it('reveals an approval from the locator, drawer switcher, and cross-session bar', async () => {
  await page.viewport(1440, 900);
  renderActivityTrack();
  const locator = page.getByRole('region', { name: 'Needs you', exact: true });
  await expect.element(locator).toBeVisible();
  expect(locator.element().querySelector('[data-nc-activity="working"]')).toBeNull();
  await locator.getByRole('button', { name: 'Reviewer Waiting for approval' }).click();
  await expect.element(page.getByRole('heading', { name: 'Approve the review?' })).toBeVisible();
  const switcher = () => page.getByRole('button', { name: /^Switch conversation/ });
  const popover = page.getByRole('dialog', { name: 'Conversations and activity' });
  await switcher().click();
  const running = popover.getByRole('group', { name: 'Running' });
  await expect.element(running.getByText('Compacting')).toBeVisible();
  expect([...running.element().querySelectorAll('[data-nc-working-kind]')].map(icon => icon.getAttribute('data-nc-working-kind')))
    .toEqual(['agent', 'flow']);
  const watches = popover.getByRole('group', { name: 'Watching' });
  expect(watches.element().querySelector('[data-nc-working-kind="watch"]')).toBeTruthy();
  await popover.getByRole('button', { name: 'Project conversation', exact: true }).click();
  const primary = page.getByRole('complementary', { name: 'Project conversation', exact: true });
  await expect.element(primary).toBeVisible();
  await expect.element(primary.getByText('Reviewer · Waiting for approval')).toBeVisible();
  await switcher().click();
  await popover.getByRole('group', { name: 'Needs you' })
    .getByRole('button', { name: 'Reviewer Waiting for approval' }).click();
  await expect.element(page.getByRole('heading', { name: 'Approve the review?' })).toBeVisible();
  await switcher().click();
  await popover.getByRole('button', { name: 'Project conversation', exact: true }).click();
  await primary.getByRole('button', { name: 'Switch', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Approve the review?' })).toBeVisible();
});

it('shows mobile switcher badges and sorts active conversations above Primary', async () => {
  await page.viewport(390, 844);
  renderActivityTrack();
  const trigger = page.getByRole('button', { name: /^Switch conversation,/ });
  await expect.poll(() => trigger.query()?.querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity'))
    .toBe('attention');
  await trigger.click();
  const sheet = page.getByRole('dialog', { name: 'Switch conversation', exact: true });
  const list = sheet.getByRole('list');
  await expect.element(list).toBeVisible();
  expect([...list.element().querySelectorAll('li')].map(row => row.textContent)).toEqual([
    expect.stringContaining('Reviewer'), expect.stringContaining('Build worker'), expect.stringContaining('Project conversation'),
  ]);
  await expect.element(sheet.getByText(/Waiting for approval/)).toBeVisible();
  await expect.element(sheet.getByText(/Compacting/)).toBeVisible();
  await sheet.getByRole('button', { name: /^Reviewer/ }).click();
  await expect.element(page.getByRole('heading', { name: 'Approve the review?' })).toBeVisible();
});

it('keeps sessionless Flow work visible in Progress and selects its node in the report', async () => {
  await page.viewport(1440, 900);
  const track = fixtureTrack('project', { areaId: 'project-area' });
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => {
    const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
    if (path === '/api/v1/tracks/project') return ok({
      ...fixtureSnapshot(track, [], fixtureReport('# Project report')),
      tasks: [
        { id: 'watch-task', blockId: 'flow:ci', taskKey: 'ci', trackId: track.id, kind: 'flow_watch',
          status: 'running', createdAtMs: 1, updatedAtMs: 2, context: { flowNode: true, title: 'Wait for CI' } },
        { id: 'build-task', blockId: 'flow:build', taskKey: 'build', trackId: track.id, kind: 'command',
          status: 'running', createdAtMs: 1, updatedAtMs: 2, context: { flowNode: true, title: 'Build release' } },
        { id: 'verify-task', blockId: 'flow:verify', taskKey: 'verify', trackId: track.id, kind: 'command',
          status: 'verifying', createdAtMs: 1, updatedAtMs: 2, context: { flowNode: true, title: 'Verify release' } },
      ],
    });
    if (path === '/api/v1/tracks/project/views') return ok({
      flow: { nodes: [{ id: 'ci', title: 'Wait for CI', doKind: 'watch', status: 'waiting' },
        { id: 'build', title: 'Build release', status: 'running' },
        { id: 'verify', title: 'Verify release', status: 'verifying' }] },
    });
    return undefined;
  } });
  const progress = page.getByRole('region', { name: 'Progress', exact: true });
  const toggle = progress.getByRole('button', { name: 'Progress', exact: true });
  await expect.element(toggle).toHaveAccessibleDescription('Flow running');
  expect(page.getByRole('region', { name: 'Needs you', exact: true }).query()).toBeNull();
  await toggle.click();
  await expect.element(toggle).not.toHaveAccessibleDescription('Flow running');
  const running = progress.getByRole('button', { name: 'Build release Running task', exact: true });
  await expect.element(running).toBeVisible();
  expect(running.element().textContent).toBe('Build release');
  expect(running.element().querySelector('[data-nc-working-kind="flow"]')).not.toBeNull();
  const watch = progress.getByRole('button', { name: 'Wait for CI Watching', exact: true });
  expect(watch.element().querySelector('[data-nc-working-kind="watch"]')).not.toBeNull();
  await watch.click();
  await expect.element(page.getByRole('region', { name: 'Flow', exact: true }).getByRole('button', { name: /Wait for CI/ }))
    .toHaveAttribute('aria-pressed', 'true');
  const verify = progress.getByRole('button', { name: 'Verify release Verifying' });
  const button = verify.element();
  expect(button.getBoundingClientRect().height).toBe(27);
  expect(getComputedStyle(button).fontSize).toBe('12.5px');
  const status = button.querySelector('[data-nc-activity="working"]')!.parentElement!;
  expect(status.getBoundingClientRect().width).toBe(18);
  expect(status.getBoundingClientRect().right).toBeCloseTo(toggle.element().getBoundingClientRect().right - 24, 2);
  await verify.click();
  const node = page.getByRole('region', { name: 'Flow', exact: true }).getByRole('button', { name: /Verify release/ });
  await expect.element(node).toHaveAttribute('aria-pressed', 'true');
  await expect.element(node).toHaveAttribute('data-nc-arrived');
});

it('shows only the highest Track activity on a collapsed Area header', async () => {
  await page.viewport(1440, 900);
  const tracks = [fixtureTrack('project', { areaId: 'project-area' }), fixtureTrack('other', { areaId: 'project-area' })];
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => {
    const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
    if (path === '/api/v1/areas/project-area/tracks?includeClosed=true') return ok(tracks);
    if (path.startsWith('/api/v1/overlays?')) return ok({ tracks: [
      { trackId: 'project', areaId: 'project-area', isWorking: true },
      { trackId: 'other', areaId: 'project-area', hasBlockedSession: true },
    ] });
    return undefined;
  } });
  const expanded = page.getByRole('button', { name: 'Collapse area Project', exact: true });
  const area = page.getByRole('group', { name: 'area Project', exact: true });
  await expect.poll(() => area.query()?.querySelector('[data-nc-activity="failed"]')?.getAttribute('data-nc-activity')).toBe('failed');
  const trackMarker = area.element().querySelector('[data-nc-activity="failed"]')!;
  const trackAxis = trackMarker.getBoundingClientRect().left + trackMarker.getBoundingClientRect().width / 2;
  await expanded.click();
  const header = page.getByRole('button', { name: 'Expand area Project', exact: true });
  await expect.element(header).toHaveAccessibleDescription('Needs repair');
  const marker = header.element().querySelector('[data-nc-activity]')!;
  expect(marker.getAttribute('data-nc-activity')).toBe('failed');
  const slot = marker.parentElement!;
  expect(slot.getBoundingClientRect().left + slot.getBoundingClientRect().width / 2).toBeCloseTo(trackAxis, 2);
  await userEvent.hover(document.body);
  (header.element() as HTMLButtonElement).blur();
  await expect.poll(() => getComputedStyle(slot).opacity).toBe('1');
  const left = slot.getBoundingClientRect().left;
  await userEvent.hover(header.element());
  await expect.poll(() => getComputedStyle(slot).opacity).toBe('0');
  expect(slot.getBoundingClientRect().left).toBeCloseTo(left, 2);
  await header.click();
  expect(page.getByRole('button', { name: 'Collapse area Project', exact: true }).element().querySelector('[data-nc-activity]')).toBeNull();
});

it('lands on the workspace retry notice from a failed source', async () => {
  await page.viewport(1440, 900);
  const track = fixtureTrack('project', { areaId: 'project-area' });
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => path === '/api/v1/tracks/project'
    ? { status: 200, statusText: 'OK', body: {
      ...fixtureSnapshot(track, [], fixtureReport('# Project report')), workspacePreparation: 'failed',
    } } : undefined });
  const locator = page.getByRole('region', { name: 'Needs you', exact: true });
  await locator.getByRole('button', { name: 'Workspace Workspace setup failed' }).click();
  const retry = page.getByRole('button', { name: 'Retry workspace setup', exact: true });
  await expect.element(retry).toBeVisible();
  await expect.poll(() => retry.element().closest('[data-nc-arrived]')?.id).toBe('workspace-setup');
});

it('keeps an archived pending approval reachable from the mobile dock switcher', async () => {
  await page.viewport(390, 844);
  const track = fixtureTrack('project', { areaId: 'project-area', leadSessionId: 'primary' });
  const primary = fixtureSession('primary', track.id, { isLead: true, title: 'Project conversation' });
  const archived = fixtureSession('archived-worker', track.id, { title: 'Archived reviewer', archivedAtMs: 5 });
  const approval = {
    id: 'approve-archived', executionId: 'exec-archived', sessionId: archived.id, title: 'Approve archived?',
    options: [{ id: 'approve', label: 'Approve', isApproval: true }], createdAtMs: 1,
  };
  const sessions = [primary, archived];
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => {
    if (path === '/api/v1/tracks/project') return {
      status: 200, statusText: 'OK', body: {
        ...fixtureSnapshot(track, sessions, fixtureReport('# Project report')), pendingApprovals: [approval],
      },
    };
    const session = sessions.find(row => path.startsWith(`/api/v1/sessions/${row.id}/items?`));
    if (session !== undefined) return {
      status: 200, statusText: 'OK', body: {
        ...sessionPage(session),
        readonlyReason: session.id === archived.id ? 'archived' : null,
        canReopen: session.id === archived.id,
      },
    };
    return undefined;
  } });
  const trigger = page.getByRole('button', { name: /^Switch conversation,/ });
  await expect.poll(() => trigger.query()?.querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity'))
    .toBe('attention');
  await trigger.click();
  const sheet = page.getByRole('dialog', { name: 'Switch conversation', exact: true });
  await expect.element(sheet.getByText(/Archived reviewer/)).toBeVisible();
  await sheet.getByRole('button', { name: /^Archived reviewer/ }).click();
  await expect.element(page.getByRole('button', { name: 'Restore conversation', exact: true })).toBeVisible();
});

it('displays the Track title rather than Lead for an untitled Primary in the drawer switcher', async () => {
  await page.viewport(1440, 900);
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Release checklist', leadSessionId: 'primary' });
  const primary = fixtureSession('primary', track.id, { isLead: true, title: 'Lead' });
  const reviewer = fixtureSession('reviewer', track.id, { title: 'Reviewer' });
  const approval = {
    id: 'approve-review', executionId: 'execution', sessionId: reviewer.id, title: 'Approve the review?',
    options: [{ id: 'approve', label: 'Approve', isApproval: true }], createdAtMs: 1,
  };
  const sessions = [primary, reviewer];
  renderDailyFixture({ initial: '/track/project', reply: ({ path }) => {
    if (path === '/api/v1/tracks/project') return {
      status: 200, statusText: 'OK', body: {
        ...fixtureSnapshot(track, sessions, fixtureReport('# Project report')), pendingApprovals: [approval],
      },
    };
    const session = sessions.find(row => path.startsWith(`/api/v1/sessions/${row.id}/items?`));
    if (session !== undefined) return {
      status: 200, statusText: 'OK', body: {
        ...sessionPage(session),
        pendingInteractions: session.id === reviewer.id ? [{ ...approval, kind: 'approval', canRespond: true }] : [],
      },
    };
    return undefined;
  } });
  await page.getByRole('region', { name: 'Needs you', exact: true })
    .getByRole('button', { name: 'Reviewer Waiting for approval' }).click();
  await page.getByRole('button', { name: /^Switch conversation/ }).click();
  const popover = page.getByRole('dialog', { name: 'Conversations and activity' });
  await expect.element(popover.getByRole('button', { name: 'Release checklist', exact: true })).toBeVisible();
  expect(popover.getByRole('button', { name: 'Lead', exact: true }).query()).toBeNull();
});
