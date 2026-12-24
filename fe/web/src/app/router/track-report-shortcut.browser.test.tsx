import '../../styles/entry.css';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

afterEach(cleanup);

function pressReportShortcut(options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key: '/', ctrlKey: true, cancelable: true, ...options });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function setup(initial = '/track/project') {
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Release planning', leadSessionId: 'lead' });
  const lead = fixtureSession('lead', track.id, { title: 'Lead', isLead: true });
  const review = fixtureSession('review', track.id, { title: 'Release review' });
  const reportText = Array.from({ length: 45 }, (_, index) => `Paragraph ${index + 1} of the release plan.`).join('\n\n');
  let revision = 1;
  const fixture = renderDailyFixture({
    initial,
    reply: request => {
      if (request.path === '/api/v1/tracks/project') {
        return sessionReply(fixtureSnapshot(track, [lead, review], fixtureReport(`# Release plan ${revision}\n\n${reportText}`, revision)));
      }
      if (request.path.startsWith('/api/v1/sessions/review/items?')) {
        return sessionReply(sessionPage(review, [
          sessionItem(review.id, 2, 'Review the release notes', 'user'),
          sessionItem(review.id, 3, '[Open the release plan](/track/project#prose-h1)'),
        ]));
      }
      return undefined;
    },
  });
  return {
    ...fixture,
    publishRevision: async () => {
      revision += 1;
      await fixture.client.invalidateQueries({ queryKey: queryKeys.trackDetail(track.id) });
    },
  };
}

it('toggles the Report around the same conversation, caret and reading position', async () => {
  await page.viewport(1440, 900);
  const { publishRevision, router, requests } = setup();
  const report = page.getByRole('region', { name: 'Track report', exact: true });
  const split = page.getByRole('complementary', { name: 'Release review', exact: true });
  const centered = page.getByRole('region', { name: 'Release review', exact: true });
  const heading = (version: number) => report.getByRole('heading', { name: `Release plan ${version}`, exact: true });
  await expect.element(heading(1)).toBeVisible();
  const reportElement = report.element();
  expect(pressReportShortcut()).toBe(false);
  await page.getByRole('button', { name: 'Conversation Release review', exact: true }).click();
  await expect.element(split.getByText('Review the release notes')).toBeVisible();

  const reportPage = document.querySelector<HTMLElement>('[data-nc-track-page]')!;
  const composer = split.getByRole('combobox', { name: 'Message', exact: true });
  await composer.fill('Check the release owner');
  const editor = composer.element();
  const caret = document.getSelection()!;
  caret.collapse(editor.firstChild, 5);
  const entry = router.history.location;

  // Hide before the browser delivers its scroll event.
  act(() => {
    reportPage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 480 }));
    reportPage.scrollTop = 480;
    expect(pressReportShortcut()).toBe(true);
  });
  await expect.element(reportElement).not.toBeVisible();
  await expect.element(centered.getByText('Review the release notes')).toBeVisible();
  const headerTerminal = page.getByRole('button', { name: 'New terminal', exact: true });
  await expect.element(headerTerminal).toBeVisible();
  expect(headerTerminal.element().closest('header')).not.toBeNull();
  await expect.element(centered.getByRole('combobox', { name: 'Message', exact: true })).toHaveFocus();
  expect(centered.getByRole('combobox', { name: 'Message', exact: true }).element()).toBe(editor);
  expect(caret.focusOffset).toBe(5);
  expect(editor.textContent).toBe('Check the release owner');
  act(() => { expect(pressReportShortcut({ repeat: true })).toBe(true); });
  expect(pressReportShortcut({ isComposing: true })).toBe(false);
  await expect.element(centered).toBeVisible();

  await publishRevision();
  await expect.element(reportElement).not.toBeVisible();
  await userEvent.keyboard('{Meta>}/{/Meta}');
  await expect.element(heading(2)).toBeVisible();
  await expect.element(composer).toHaveFocus();
  expect(composer.element()).toBe(editor);
  expect(caret.focusOffset).toBe(5);
  await expect.poll(() => reportPage.scrollTop).toBe(480);
  expect(router.history.location).toEqual(entry);
  expect(requests.filter(request => request.method === 'POST' && request.path.includes('/messages'))).toEqual([]);

  await userEvent.keyboard('{Control>}p{/Control}');
  const fileSearch = page.getByRole('combobox', { name: 'File path or name', exact: true });
  await expect.element(fileSearch).toBeVisible();
  expect(pressReportShortcut()).toBe(false);
  await userEvent.keyboard('{Escape}');
  await expect.element(fileSearch).not.toBeInTheDocument();
  await expect.element(report).toBeVisible();

  (split.getByRole('button', { name: 'Close conversation', exact: true }).element() as HTMLElement).focus();
  await userEvent.keyboard('{Control>}/{/Control}');
  await expect.element(centered).toHaveFocus();
  await act(() => router.navigate({ to: '/track/project', hash: 'prose-h1' }));
  await expect.element(heading(2)).toHaveAttribute('data-nc-arrived');
  await expect.element(split.getByText('Review the release notes')).toBeVisible();
  expect(reportPage.scrollTop).toBeLessThan(480);
});

it('reveals the hidden Report when chat links to the current anchor', async () => {
  await page.viewport(1440, 900);
  setup('/track/project#prose-h1');
  const heading = page.getByRole('heading', { name: 'Release plan 1', exact: true });
  await expect.element(heading).toHaveAttribute('data-nc-arrived');
  await page.getByRole('button', { name: 'Conversation Release review', exact: true }).click();
  await expect.element(page.getByRole('complementary', { name: 'Release review', exact: true })).toBeVisible();
  await userEvent.keyboard('{Control>}/{/Control}');
  const centered = page.getByRole('region', { name: 'Release review', exact: true });
  await centered.getByRole('button', { name: 'Open the release plan', exact: true }).click();
  await expect.element(heading).toBeVisible();
});
