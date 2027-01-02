import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import '../../styles/entry.css';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { sessionPage, sessionReply } from './conversation-session-data.ts';

afterEach(async () => {
  cleanup();
  document.getElementById('root')?.remove();
  delete document.documentElement.dataset.theme;
  await page.viewport(1280, 800);
});

it.each(['light', 'dark'])('shows read-only pinned context in Track report in %s mode', async theme => {
  const mobile = theme === 'dark';
  await page.viewport(mobile ? 390 : 1280, 844);
  const primary = fixtureSession('lead', 'project', { isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Release notes', leadSessionId: primary.id });
  const report = { ...fixtureReport(), pinnedMarkdown: '- Keep system prompts static\n- Cap pinned context at `4 KB`', pinnedRev: 2 };
  renderDailyFixture({
    initial: '/track/project',
    themeStorage: { getItem: () => theme, setItem: () => undefined },
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [primary], report));
      if (request.path.startsWith('/api/v1/sessions/lead/items?')) return sessionReply(sessionPage(primary));
      return undefined;
    },
  });
  const zone = page.getByRole('region', { name: 'Pinned context' });
  await expect.element(zone.getByText('Keep system prompts static')).toBeVisible();
  expect(document.documentElement.dataset.theme).toBe(theme);
  expect(zone.element().textContent).not.toContain('Edit');
  if (mobile) expect(zone.element().clientWidth).toBeGreaterThan(window.innerWidth * 0.8);
  await zone.getByRole('button', { name: 'Collapse pinned context' }).click();
  await expect.element(zone.getByRole('button', { name: 'Expand pinned context' })).toBeVisible();
});
