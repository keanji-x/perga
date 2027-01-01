import '../../styles/entry.css';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { sessionLinkUrl, trackReportLinkUrl } from '../../../../core/domain/report.ts';
import { sessionPreviewOperation } from '../../../../core/domain/conversation-display.ts';
import { invalidationPlanFor } from '../../../../core/events/invalidation-plan.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionItem, sessionPage, sessionReply, sessionTurn } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

afterEach(() => {
  cleanup();
  document.getElementById('root')?.remove();
});

async function setup({ newlyCreated = false, previewReady }: { newlyCreated?: boolean; previewReady?: Promise<void> } = {}) {
  await page.viewport(1440, 900);
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Source Track' });
  const destination = fixtureTrack(`trk_${'e'.repeat(32)}`, { areaId: track.areaId, title: 'Destination Track' });
  const active = fixtureSession('ses_active', track.id, { title: 'Active conversation', isLead: true, hasItems: true });
  const archived = fixtureSession('ses_archived', track.id, { title: 'Archived conversation', archivedAtMs: 42 });
  const foreign = fixtureSession('ses_foreign', destination.id, { title: 'Destination conversation', hasItems: true });
  const minted = fixtureSession(`ses_${'b'.repeat(32)}`, track.id, { title: 'Minted conversation' });
  const newSession = fixtureSession('ses_new', track.id, { title: 'New conversation' });
  const missingId = 'ses_missing';
  const report = fixtureReport([
    `[Open local](${sessionLinkUrl(active.id)})`,
    `[Open archive](${sessionLinkUrl(archived.id)})`,
    `[Open destination](${sessionLinkUrl(foreign.id)})`,
    `[Missing session](${sessionLinkUrl(missingId)})`,
    `[New session](${sessionLinkUrl(newSession.id)})`,
    `[Linked Report](${trackReportLinkUrl(destination.id)})`,
    '[Workspace notes](./notes.md)',
    `[Review step](${trackReportLinkUrl(destination.id)}#flow:review)`,
  ].join(' · '));
  const destinationReport = fixtureReport(`[Nested conversation](${sessionLinkUrl(foreign.id)})`);
  const activeItems = [
    sessionItem(active.id, 1, `> [Archive reference](${sessionLinkUrl(archived.id)})\n\nA reference for later.`, 'user'),
    sessionItem(active.id, 2, `[Chat conversation](${sessionLinkUrl(foreign.id)}) · [Chat Track](${trackReportLinkUrl(destination.id)}) · \`${minted.id}\` · ${destination.id} · src/main.ts`),
  ];
  const foreignItems = [
    sessionItem(foreign.id, 1, 'An older message.'),
    sessionItem(foreign.id, 2, 'Please check the rollout.', 'user'),
    sessionItem(foreign.id, 3, 'Rollout checks passed.'),
    sessionItem(foreign.id, 4, 'Background activity.', 'system'),
  ];
  let resolvedNewSession = false;
  let foreignPreviewStatus = 200;
  const view = renderDailyFixture({ initial: '/track/project', reply: async ({ path }) => {
    if (path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track,
      [active, archived, minted, ...(resolvedNewSession ? [newSession] : [])], report));
    if (path === `/api/v1/tracks/${destination.id}`) return sessionReply(fixtureSnapshot(destination, [foreign], destinationReport));
    if (path === `/api/v1/tracks/${destination.id}/views`) return sessionReply({ flow: {
      nodes: [{ id: 'review', title: 'Review rollout', status: 'done', outcomeSummary: 'All checks passed.' }],
    } });
    if (path.endsWith('/views')) return sessionReply({});
    if (path.startsWith('/api/v1/tracks/project/files?')) {
      const text = `[File conversation](${sessionLinkUrl(foreign.id)}) · [File Track](${trackReportLinkUrl(destination.id)})`;
      return sessionReply({ path: 'notes.md', text, size: text.length, truncated: false });
    }
    if (path === sessionPreviewOperation(missingId).path) return { status: 404, statusText: 'Not Found', body: {} };
    if (newlyCreated && path === sessionPreviewOperation(newSession.id).path) resolvedNewSession = true;
    if (path === sessionPreviewOperation(foreign.id).path) {
      if (previewReady !== undefined) await previewReady;
      if (foreignPreviewStatus !== 200) return {
        status: foreignPreviewStatus, statusText: '', body: {},
      };
      return sessionReply({ ...sessionPage(foreign, [...foreignItems,
        sessionItem(foreign.id, 5, 'Discarded reply', 'assistant_text', 'discarded')]),
        turns: [{ ...sessionTurn(foreign.id, 'discarded', 'completed'), turnIndex: 2, supersededByEpoch: 2 }] });
    }
    for (const session of [active, archived, foreign, minted, newSession]) {
      if (path.startsWith(`/api/v1/sessions/${session.id}/items?`)) {
        return sessionReply(sessionPage(session, session.id === active.id ? activeItems : session.id === foreign.id ? foreignItems : []));
      }
    }
    return undefined;
  } });
  return { ...view, destination, active, archived, foreign, minted, newSession, missingId,
    setForeignPreviewStatus: (status: number) => { foreignPreviewStatus = status; },
    previewReads: (id: string) => view.requests.filter(({ path }) => path === sessionPreviewOperation(id).path) };
}

function link(label: string) {
  return page.getByRole('button', { name: label, exact: true });
}

function drawer(title: string) {
  return page.getByRole('complementary', { name: title, exact: true });
}

it.each([
  ['Open local', 'active'],
  ['Open archive', 'archived'],
] as const)('opens %s on the current Track without a session lookup', async (label, kind) => {
  const fixture = await setup();
  const session = fixture[kind];
  await link(label).click();
  await expect.element(drawer(session.title!)).toBeVisible();
  expect(fixture.previewReads(session.id)).toHaveLength(0);
  expect(fixture.router.state.location.pathname).toBe('/track/project');
  if (kind === 'archived') await expect.element(drawer(session.title!).getByRole('textbox')).not.toBeInTheDocument();
});

it('refreshes the current Track to open a session first found by lookup', async () => {
  const fixture = await setup({ newlyCreated: true });
  await link('New session').click();
  await expect.element(drawer('New conversation')).toBeVisible();
  expect(fixture.previewReads(fixture.newSession.id)).toHaveLength(1);
  expect(fixture.router.state.location.pathname).toBe('/track/project');
});

it('resolves the destination Track and opens the linked conversation after navigation', async () => {
  const fixture = await setup();
  await link('Open destination').click();
  await expect.element(drawer('Destination conversation')).toBeVisible();
  expect(fixture.router.state.location.pathname).toBe(`/track/${fixture.destination.id}`);
  expect(fixture.previewReads(fixture.foreign.id)).toHaveLength(1);
});

it('refreshes a cached destination Track that is missing the linked conversation', async () => {
  const fixture = await setup();
  const queryKey = queryKeys.trackDetail(fixture.destination.id);
  fixture.client.setQueryDefaults(queryKey, { staleTime: 30_000 });
  fixture.client.setQueryData(queryKey, fixtureSnapshot(fixture.destination, [], fixtureReport('# Cached Report')));

  await link('Open destination').click();
  await expect.element(drawer('Destination conversation')).toBeVisible();
  await expect.element(page.getByText('This conversation no longer exists.')).not.toBeInTheDocument();
  expect(fixture.requests.some(({ path }) => path === `/api/v1/tracks/${fixture.destination.id}`)).toBe(true);
});

it('reads the latest visible messages on hover and reuses that result to open the conversation', async () => {
  const fixture = await setup();
  await expect.element(link('Open destination')).toBeVisible();
  expect(fixture.previewReads(fixture.foreign.id)).toHaveLength(0);
  await link('Open destination').hover();
  const preview = page.getByRole('dialog', { name: 'Preview: Open destination' });
  await expect.element(preview.getByRole('heading', { name: 'Destination conversation' })).toBeVisible();
  await expect.element(preview.getByText('Discarded reply', { exact: false })).not.toBeInTheDocument();
  await expect.element(preview.getByText('Please check the rollout.', { exact: false })).toBeVisible();
  await expect.element(preview.getByText('Rollout checks passed.', { exact: false })).toBeVisible();
  await expect.element(preview.getByText('An older message.', { exact: false })).not.toBeInTheDocument();
  await expect.element(preview.getByText('Background activity.', { exact: false })).not.toBeInTheDocument();
  await preview.getByRole('button', { name: 'Open conversation', exact: true }).click();
  await expect.element(drawer('Destination conversation')).toBeVisible();
  expect(fixture.previewReads(fixture.foreign.id)).toHaveLength(1);
});

it('keeps the shared lookup pending across session.updated after the hover closes', async () => {
  let finishPreview!: () => void;
  const previewReady = new Promise<void>(resolve => { finishPreview = resolve; });
  const fixture = await setup({ previewReady });
  let opens = 0;
  const unsubscribe = fixture.router.subscribe('onBeforeNavigate', ({ toLocation }) => {
    if (toLocation.state.ncOpenSession?.sessionId === fixture.foreign.id) opens++;
  });
  try {
    await link('Open destination').hover();
    const preview = page.getByRole('dialog', { name: 'Preview: Open destination' });
    await expect.element(preview.getByText('Loading conversation…')).toBeVisible();
    const previewElement = preview.element();
    await preview.getByRole('button', { name: 'Open conversation', exact: true }).click();
    await expect.poll(() => previewElement.isConnected).toBe(false);
    const session = fixture.foreign;
    const plan = invalidationPlanFor({ ev: 'session.updated', data: { track_id: session.trackId, session } });
    act(() => applyEventEffects(fixture.client, [
      { type: 'write-through', writes: plan.writeThrough }, { type: 'invalidate', keys: plan.invalidate },
    ]));
    finishPreview();
    await expect.element(drawer('Destination conversation')).toBeVisible();
    await expect.element(page.getByText('Could not open conversation.')).not.toBeInTheDocument();
    expect(opens).toBe(1);
    expect(fixture.previewReads(fixture.foreign.id)).toHaveLength(1);
  } finally {
    unsubscribe();
    finishPreview();
  }
});

it('shows a missing-session message on hover and on direct activation', async () => {
  const fixture = await setup();
  const missing = link('Missing session');
  await missing.hover();
  const preview = page.getByRole('dialog', { name: 'Preview: Missing session' });
  await expect.element(preview.getByText('This conversation could not be found.')).toBeVisible();
  expect(fixture.previewReads(fixture.missingId)).toHaveLength(1);
  await userEvent.keyboard('{Escape}');
  await missing.click();
  await expect.element(page.getByRole('alert').getByText('This conversation could not be found.')).toBeVisible();
  expect(fixture.router.state.location.pathname).toBe('/track/project');
});

it.each([
  [404, 'This conversation could not be found.'],
  [403, 'Could not load conversation.'],
] as const)('replaces cached preview content when refetch returns %i', async (status, message) => {
  const fixture = await setup();
  await link('Open destination').hover();
  const preview = page.getByRole('dialog', { name: 'Preview: Open destination' });
  const heading = preview.getByRole('heading', { name: 'Destination conversation' });
  const latestReply = preview.getByText('Rollout checks passed.', { exact: false });
  await expect.element(latestReply).toBeVisible();

  fixture.setForeignPreviewStatus(status);
  await act(async () => {
    await fixture.client.refetchQueries({ queryKey: queryKeys.sessionPreview(fixture.foreign.id), exact: true });
  });
  await expect.element(preview.getByText(message, { exact: true })).toBeVisible();
  await expect.element(heading).not.toBeInTheDocument();
  await expect.element(latestReply).not.toBeInTheDocument();
  expect(fixture.previewReads(fixture.foreign.id)).toHaveLength(2);
});

it('loads the preview when the reader retries a transient failure', async () => {
  const fixture = await setup();
  fixture.setForeignPreviewStatus(503);
  await link('Open destination').hover();
  const preview = page.getByRole('dialog', { name: 'Preview: Open destination' });
  await expect.element(preview.getByText('Could not load conversation.', { exact: true })).toBeVisible();

  fixture.setForeignPreviewStatus(200);
  await preview.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(preview.getByRole('heading', { name: 'Destination conversation' })).toBeVisible();
  await expect.element(preview.getByText('Rollout checks passed.', { exact: false })).toBeVisible();
});

it('opens conversation links and reference chips from Chat', async () => {
  const fixture = await setup();
  await link('Open local').click();
  const chat = drawer('Active conversation');
  const chatSession = chat.getByRole('button', { name: 'Chat conversation', exact: true });
  await chatSession.hover();
  await expect.element(page.getByRole('dialog', { name: 'Preview: Chat conversation' })
    .getByRole('heading', { name: 'Destination conversation' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  const chip = chat.getByRole('button', { name: 'Archive reference Conversation' });
  await chip.click();
  await expect.element(drawer('Archived conversation')).toBeVisible();
  expect(fixture.previewReads(fixture.archived.id)).toHaveLength(0);

  await link('Open local').click();
  await chat.getByRole('button', { name: fixture.minted.id, exact: true }).click();
  await expect.element(drawer('Minted conversation')).toBeVisible();
  await link('Open local').click();
  await expect.element(chat.getByRole('button', { name: fixture.destination.id, exact: true })).toBeVisible();
  await expect.element(chat.getByRole('button', { name: 'src/main.ts', exact: true })).not.toBeInTheDocument();
  await chat.getByRole('button', { name: 'Chat Track', exact: true }).click();
  await expect.poll(() => fixture.router.state.location.pathname).toBe(`/track/${fixture.destination.id}`);
});

it('previews nested Report session links and opens sessions from Workspace Markdown', async () => {
  const fixture = await setup();
  await link('Linked Report').hover();
  const report = page.getByRole('dialog', { name: 'Preview: Linked Report' });
  await report.getByRole('button', { name: 'Nested conversation' }).hover();
  await expect.element(page.getByRole('dialog', { name: 'Preview: Nested conversation' })
    .getByRole('heading', { name: 'Destination conversation' })).toBeVisible();
  await userEvent.keyboard('{Escape}{Escape}');

  await link('Workspace notes').click();
  await expect.element(link('File Track')).toBeVisible();
  await link('File conversation').click();
  await expect.element(drawer('Destination conversation')).toBeVisible();
  expect(fixture.router.state.location.pathname).toBe(`/track/${fixture.destination.id}`);
});

it('previews a Flow node and navigates to its anchor', async () => {
  const fixture = await setup();
  const step = link('Review step');
  await step.hover();
  await expect.element(page.getByRole('dialog', { name: 'Preview: Review step' })
    .getByRole('heading', { name: 'Review rollout' })).toBeVisible();
  await step.click();
  await expect.poll(() => fixture.router.state.location.hash).toBe('flow:review');
  await expect.element(page.getByRole('button', { name: /Review rollout/ })).toBeVisible();
});
