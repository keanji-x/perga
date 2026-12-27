import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

afterEach(cleanup);

function renameDialog() {
  const dialog = page.getByRole('dialog', { name: 'Rename conversation', exact: true });
  return { dialog, input: dialog.getByRole('textbox', { name: 'Conversation title' }), save: dialog.getByRole('button', { name: 'Save', exact: true }) };
}

async function requestRename(title: string) {
  await page.getByRole('button', { name: `Actions for conversation: ${title}`, exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'Rename conversation', exact: true }).click();
  return renameDialog();
}

function renderRenameFixture() {
  const fixture = renderSessionFixture({
    initial: '/track/daily?panel=conversations',
    reply: request => {
      if (request.method !== 'PATCH' || request.path !== '/api/v1/sessions/second-planner') return undefined;
      const { title } = request.body as { title: string };
      const session = { ...fixture.sessions[1], title };
      fixture.sessions[1] = session;
      return sessionReply(session);
    },
  });
  fixture.items.set('second-planner', [sessionItem('second-planner', 1, 'Original conversation history.')]);
  return fixture;
}

it.each([1280, 390])('renames an existing conversation and opens its original history at %ipx', async width => {
  await page.viewport(width, 844);
  const fixture = renderRenameFixture();
  fixture.sessions[1].updatedAtMs = 10;
  fixture.sessions.push(fixtureSession('same-title', 'daily', { title: 'Other conversation', updatedAtMs: 2 }));

  const originalRows = page.getByRole('button', { name: 'Conversation Other conversation', exact: true });
  await expect.element(originalRows.first()).toBeVisible();
  expect(originalRows.elements()).toHaveLength(2);
  const { dialog, input, save } = await requestRename('Other conversation');
  await expect.element(input).toHaveValue('Other conversation');
  await expect.element(input).toHaveFocus();
  await input.fill('   ');
  await expect.element(save).toBeDisabled();
  await input.fill('  Deployment review  ');
  await save.click();

  await expect.element(dialog).not.toBeInTheDocument();
  const row = page.getByRole('button', { name: 'Conversation Deployment review', exact: true });
  await expect.element(row).toBeVisible();
  await expect.element(originalRows).toBeVisible();
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toEqual([
    expect.objectContaining({ path: '/api/v1/sessions/second-planner', body: { title: 'Deployment review' } }),
  ]);
  await row.click();
  await expect.element(page.getByRole(width === 390 ? 'dialog' : 'complementary', { name: 'Deployment review', exact: true })).toBeVisible();
  await expect.element(page.getByText('Original conversation history.', { exact: true })).toBeVisible();
});

it.each([1280, 390])('renames the open conversation from its title at %ipx', async width => {
  await page.viewport(width, 844);
  const originalTitle = 'Other conversation';
  const newTitle = `Release review ${'W'.repeat(80)}`;
  const fixture = renderRenameFixture();
  await page.getByRole('button', { name: `Conversation ${originalTitle}`, exact: true }).click();
  const surface = (title: string) => page.getByRole(width === 390 ? 'dialog' : 'complementary', { name: title, exact: true });
  const title = surface(originalTitle).getByRole('heading', { name: originalTitle, exact: true });
  const titleStart = { position: { x: 8, y: 8 } };
  const { dialog, input, save } = renameDialog();
  await title.click(titleStart);
  expect(dialog.query()).toBeNull();
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(0);

  await title.dblClick(titleStart);
  await expect.element(dialog).toBeVisible();
  await expect.element(input).toHaveValue(originalTitle);
  await expect.element(input).toHaveFocus();
  await input.fill(newTitle);
  await save.click();

  await expect.element(dialog).not.toBeInTheDocument();
  const renamedHeading = surface(newTitle).getByRole('heading', { name: newTitle, exact: true });
  const titleButton = renamedHeading.getByRole('button', { name: newTitle, exact: true });
  await expect.element(titleButton).toHaveFocus();
  await expect.element(titleButton).toHaveAccessibleDescription('Rename conversation');
  const button = titleButton.element();
  expect(getComputedStyle(button).textOverflow).toBe('ellipsis');
  expect(button.scrollWidth).toBeGreaterThan(button.clientWidth);
  await expect.element(page.getByText('Original conversation history.', { exact: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(input).toHaveFocus();
  await expect.element(input).toHaveValue(newTitle);
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(titleButton).toHaveFocus();
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toEqual([
    expect.objectContaining({ path: '/api/v1/sessions/second-planner', body: { title: newTitle } }),
  ]);
  await surface(newTitle).getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(page.getByRole('button', { name: new RegExp(`^Conversation ${newTitle}(?:,|$)`) })).toBeVisible();
});

it('leaves an unsaved conversation title static', async () => {
  await page.viewport(1280, 844);
  const fixture = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  const surface = page.getByRole('complementary', { name: 'Untitled', exact: true });
  await surface.getByRole('heading', { name: 'Untitled', exact: true }).dblClick({ position: { x: 8, y: 8 } });
  expect(surface.getByRole('button', { name: 'Untitled', exact: true }).query()).toBeNull();
  expect(renameDialog().dialog.query()).toBeNull();
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toHaveLength(0);
});

it('offers Primary rename without archive and keeps the draft after a refused save', async () => {
  await page.viewport(1280, 844);
  const refusal = 'The task is no longer running. Refresh the task before updating it.';
  const fixture = renderSessionFixture({
    initial: '/track/daily?panel=conversations',
    reply: request => request.method === 'PATCH' && request.path === '/api/v1/sessions/daily-planner'
      ? { status: 409, statusText: 'Conflict', body: { code: 'conflict', error: refusal } }
      : undefined,
  });
  fixture.sessions[0] = { ...fixture.sessions[0], title: 'Lead' };

  const menuButton = page.getByRole('button', { name: 'Actions for conversation: Renamed daily Track', exact: true });
  await menuButton.click();
  await expect.element(page.getByRole('menuitem', { name: 'Archive conversation', exact: true })).not.toBeInTheDocument();
  await page.getByRole('menuitem', { name: 'Rename conversation', exact: true }).click();

  const { dialog, input, save } = renameDialog();
  await expect.element(input).toHaveValue('Renamed daily Track');
  await input.fill('Primary notes');
  await save.click();
  await expect.element(dialog.getByRole('alert')).toHaveTextContent(refusal);
  await expect.element(input).toHaveValue('Primary notes');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(menuButton).toHaveFocus();
  await expect.element(page.getByRole('button', { name: 'Conversation Renamed daily Track', exact: true })).toBeVisible();
  expect(fixture.requests.filter(request => request.method === 'PATCH')).toEqual([
    expect.objectContaining({ path: '/api/v1/sessions/daily-planner', body: { title: 'Primary notes' } }),
  ]);
});

it('renames Primary from the Conversations list on a blank Track without duplicating it in Track actions', async () => {
  await page.viewport(1280, 844);
  let primary = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Release runbook', leadSessionId: primary.id });
  const { requests } = renderDailyFixture({ initial: '/track/project', reply: request => {
    if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [primary]));
    if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(primary));
    if (request.method === 'PATCH' && request.path === '/api/v1/sessions/project-lead') {
      const { title } = request.body as { title: string };
      primary = { ...primary, title };
      return sessionReply(primary);
    }
    return undefined;
  } });

  const actions = page.getByRole('button', { name: 'Track actions for Release runbook', exact: true });
  await actions.click();
  await expect.element(page.getByRole('menuitem', { name: 'Rename Primary conversation', exact: true })).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');

  const menuButton = page.getByRole('button', { name: 'Actions for conversation: Release runbook', exact: true });
  await menuButton.click();
  await page.getByRole('menuitem', { name: 'Rename conversation', exact: true }).click();
  const { dialog, input, save } = renameDialog();
  await expect.element(input).toHaveValue('Release runbook');
  await input.fill('Release plan');
  await save.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: /^Conversation Release plan\b/ })).toBeVisible();
  expect(requests.filter(request => request.method === 'PATCH')).toEqual([
    expect.objectContaining({ path: '/api/v1/sessions/project-lead', body: { title: 'Release plan' } }),
  ]);
});

it.each(['single', 'multi'] as const)('renames the centered Primary from Track actions when hiding the Report hides the Conversations list (%s row)', async mode => {
  await page.viewport(1280, 844);
  let primary = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const review = fixtureSession('project-review', 'project', { title: 'Review' });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Release runbook', leadSessionId: primary.id });
  const { requests } = renderDailyFixture({ initial: '/track/project', reply: request => {
    if (request.path === '/api/v1/tracks/project') {
      return sessionReply(fixtureSnapshot(track, mode === 'multi' ? [primary, review] : [primary], fixtureReport('# Plan')));
    }
    if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(primary));
    if (request.method === 'PATCH' && request.path === '/api/v1/sessions/project-lead') {
      const { title } = request.body as { title: string };
      primary = { ...primary, title };
      return sessionReply(primary);
    }
    return undefined;
  } });

  await page.getByRole('button', { name: /^Conversation Release runbook\b/ }).click();
  await expect.element(page.getByRole('complementary', { name: 'Release runbook', exact: true })).toBeVisible();
  await userEvent.keyboard('{Control>}/{/Control}');

  const actions = page.getByRole('button', { name: 'Track actions for Release runbook', exact: true });
  await actions.click();
  await page.getByRole('menuitem', { name: 'Rename Primary conversation', exact: true }).click();
  const { dialog, input, save } = renameDialog();
  await expect.element(input).toHaveValue('Release runbook');
  await input.fill('Release plan');
  await save.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(actions).toHaveFocus();
  expect(requests.filter(request => request.method === 'PATCH')).toEqual([
    expect.objectContaining({ path: '/api/v1/sessions/project-lead', body: { title: 'Release plan' } }),
  ]);
  await actions.click();
  await page.getByRole('menuitem', { name: 'Rename Primary conversation', exact: true }).click();
  await expect.element(input).toHaveValue('Release plan');
});
