import '../../styles/entry.css';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { queryKeys } from '../providers/query-keys.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem } from './conversation-session-data.ts';
import { fixtureSession } from './session-contract-fixture.ts';

afterEach(cleanup);

it.each([390, 1400])('uses session metadata for unopened and open conversation titles (%ipx)', async width => {
  await page.viewport(width, 900);
  const fixture = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  fixture.sessions[0].title = 'Original title';
  fixture.items.set('daily-planner', [sessionItem('daily-planner', 1, 'Stale first input', 'user')]);
  await expect.element(page.getByRole('button', { name: /^Conversation Original title/ })).toBeVisible();
  // Mobile's compact dock already owns a reader; desktop unopened metadata needs no body read.
  if (width === 1400) expect(fixture.requests.some(request => request.path.includes('/items?') && !request.path.includes('limit=1'))).toBe(false);
  await page.getByRole('button', { name: /^Conversation Original title/ }).click();
  await expect.element(page.getByText('Stale first input', { exact: true })).toBeVisible();
  for (const title of [null, 'Manual name']) {
    fixture.sessions[0].title = title;
    await act(async () => { await fixture.client.invalidateQueries({ queryKey: queryKeys.trackDetail('daily') }); });
    const name = title ?? 'Renamed daily Track';
    await expect.element(page.getByRole(width === 390 ? 'dialog' : 'complementary', { name, exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(page.getByRole('button', { name: /^Conversation Manual name/ })).toBeVisible();
});

it('pins Primary above a newer root and uses the Track title in the drawer', async () => {
  await page.viewport(1400, 900);
  const { sessions } = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  sessions[0].title = 'Lead';
  sessions[1].updatedAtMs = sessions[0].updatedAtMs + 1;

  const card = page.getByRole('region', { name: 'Conversations', exact: true });
  const primary = card.getByRole('button', { name: 'Conversation Renamed daily Track', exact: true });
  await expect.element(primary).toBeVisible();
  expect(card.getByRole('button', { name: /^Conversation / }).elements().map(row => row.getAttribute('aria-label')))
    .toEqual(['Conversation Renamed daily Track', 'Conversation Other conversation']);

  await primary.click();
  const drawer = page.getByRole('complementary', { name: 'Renamed daily Track', exact: true });
  await expect.element(drawer.getByRole('heading', { name: 'Renamed daily Track', exact: true })).toBeVisible();
});

it('keeps an open child conversation in the Primary branch', async () => {
  await page.viewport(1400, 900);
  const { sessions } = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const primary = sessions[0];
  sessions.push(fixtureSession('flow-worker', 'daily', { title: 'Flow worker', parentSessionId: primary.id, spawnDepth: 1 }));

  const card = page.getByRole('region', { name: 'Conversations', exact: true });
  const toggle = card.getByRole('button', { name: 'Child conversations for Daily Planner conversation', exact: true });
  await toggle.click();
  const branchId = toggle.element().getAttribute('aria-controls')!;
  const child = card.getByRole('button', { name: 'Conversation Flow worker', exact: true });
  await child.click();

  await expect.element(page.getByRole('complementary', { name: 'Flow worker', exact: true })).toBeVisible();
  // The desktop drawer hides the card while keeping it mounted.
  const branch = document.getElementById(branchId);
  expect(branch?.querySelector('button[aria-current="true"]')).toHaveAttribute('aria-label', 'Conversation Flow worker');
});
