import '../../styles/entry.css';
import type { TerminalDto } from '../../../../core/api/perga-v1.ts';
import { fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import { workbenchSockets } from '../../features/track/workbench/socket-fixture.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { sessionInput, sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';

beforeAll(async () => { await import('../../systems/terminal/xterm-view.tsx'); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});
async function settle() {
  await expect.poll(() => document.getAnimations().filter(animation => animation.effect?.getTiming().iterations !== Infinity).every(animation => animation.playState !== 'running')).toBe(true);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
}

async function expectBlankConversationSheet() {
  const dialog = page.getByRole('dialog');
  const composer = dialog.getByRole('group', { name: 'Message composer', exact: true });
  await expect.element(composer.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible();
  await expect.poll(() => dialog.element().querySelector('[data-nc-thread]')?.textContent).toBe('');
  await settle();
  const frame = dialog.element().querySelector('[data-nc-sheet-frame]')!;
  const gap = frame.getBoundingClientRect().bottom - composer.element().getBoundingClientRect().bottom;
  expect(gap).toBeGreaterThanOrEqual(-1);
  expect(gap).toBeLessThan(48);
}

it.each([1440, 390, 320])('keeps the empty daily report and conversation reachable at %i', async (width) => {
  await page.viewport(width, 900);
  renderDailyFixture({ initial: width >= 960 ? '/' : '/?day=2026-10-04', reportBody: '' });
  await expect.element(page.getByRole('heading', { name: width >= 960 ? 'What would you like to move forward today?' : 'Focus for this day' })).toBeVisible();
  await settle();
  await page.screenshot({ path: `./__screenshots__/empty-audit/daily-${width}.png` });
  if (width >= 960) {
    const assistant = page.getByRole('region', { name: 'Today Assistant', exact: true });
    await expect.element(assistant.getByRole('heading', { name: 'What would you like to move forward today?' })).toBeVisible();
    await expect.element(assistant.getByRole('combobox', { name: 'Message' })).toBeVisible();
    expect(assistant.element().hasAttribute('data-nc-centered-footer')).toBe(true);
    return;
  }
  await page.getByRole('textbox', { name: 'Chat message', exact: true }).click();
  await expectBlankConversationSheet();
  await page.screenshot({ path: `./__screenshots__/empty-audit/chat-${width}.png` });
});

it.each(['report', 'flow'] as const)('hands the centered Lead conversation to the desktop drawer when %s content arrives', async (content) => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: content === 'report' ? '' : 'Untitled Track', leadSessionId: lead.id });
  const sessions = content === 'report' ? [lead] : [lead, fixtureSession('project-review', track.id, { title: 'Review' })];
  const firstMessage = 'Make a release plan';
  let sent = false;
  let published = false;
  const { client, requests } = renderDailyFixture({
    initial: '/track/project',
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, sessions,
        published && content === 'report' ? fixtureReport('# Initial plan', 2) : fixtureReport()));
      if (request.path === '/api/v1/tracks/project/views') return sessionReply(published && content === 'flow' ? { flowRev: 1, flow: {
        rev: 1, nodes: [{ id: 'release', title: 'Plan the release', doKind: 'track', status: 'done', outcome: 'ok', childTrackId: 'release' }], archived: [],
      } } : {});
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead,
        sent ? [sessionItem(lead.id, 2, firstMessage, 'user')] : []));
      if (request.method === 'POST' && request.path === '/api/v1/sessions/project-lead/messages') {
        sent = true;
        return sessionReply(sessionInput(lead.id));
      }
      return undefined;
    },
  });
  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  const composer = stage.getByRole('combobox', { name: 'Message', exact: true });
  const heading = stage.getByRole('heading', { name: 'What should this track focus on?', exact: true });
  await expect.element(heading).toBeVisible();
  const placeholder = stage.getByText('Write a message, @ to mention, or / for commands…', { exact: true });
  await expect.element(placeholder).toBeVisible();
  const reportShortcut = new KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true, cancelable: true });
  composer.element().dispatchEvent(reportShortcut);
  expect(reportShortcut.defaultPrevented).toBe(false);
  await expect.element(composer).toBeVisible();
  expect(heading.element().parentElement?.nextElementSibling).toContainElement(composer.element());
  expect(placeholder.element().closest('[data-nc-composer]')).not.toBeNull();
  await expect.element(stage.getByText('Type @ for templates or tracks · / for commands', { exact: true })).not.toBeInTheDocument();
  const rename = page.getByRole('button', { name: 'Rename track', exact: true });
  await expect.element(rename).toBeVisible();
  expect(rename.element().closest('header')).not.toBeNull();
  await expect.element(page.getByText(/Updated \d{4}-/)).not.toBeInTheDocument();
  expect(document.querySelector('[data-nc-report-empty]')).toBeNull();
  await settle();
  if (content === 'report') {
    const panel = document.querySelector('[data-nc-panel]')!;
    expect(getComputedStyle(panel).display).not.toBe('none');
    await expect.element(page.getByRole('button', { name: 'New conversation', exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'New terminal', exact: true })).toBeVisible();
    const doc = panel.previousElementSibling!.getBoundingClientRect();
    const composerBox = composer.element().getBoundingClientRect();
    expect(Math.abs((composerBox.left + composerBox.right - doc.left - doc.right) / 2)).toBeLessThan(2);
    await page.screenshot({ path: './__screenshots__/empty-audit/track-1440.png' });
  } else {
    await expect.element(page.getByRole('button', { name: 'Conversation Review', exact: true })).toBeVisible();
  }
  await composer.fill(firstMessage);
  await stage.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => requests.some(request => request.method === 'POST' && request.path.endsWith('/project-lead/messages'))).toBe(true);
  await client.invalidateQueries({ queryKey: queryKeys.harnessItems(lead.id) });
  await expect.element(stage.getByText(firstMessage, { exact: true })).toBeVisible();
  const followUp = 'Check the release owner';
  await composer.fill(followUp);

  published = true;
  await client.invalidateQueries({ queryKey: content === 'report' ? queryKeys.trackDetail(track.id) : queryKeys.trackViews(track.id) });
  const report = page.getByRole('region', { name: 'Track report', exact: true });
  await expect.element(report.getByRole('heading', { name: content === 'report' ? 'Initial plan' : 'Plan the release', exact: true })).toBeVisible();
  await expect.element(stage).not.toBeInTheDocument();
  const drawer = page.getByRole('complementary', { name: content === 'report' ? 'Untitled track' : 'Untitled Track', exact: true });
  await expect.element(drawer.getByText(firstMessage, { exact: true })).toBeVisible();
  await expect.element(drawer.getByRole('combobox', { name: 'Message', exact: true })).toHaveTextContent(followUp);

  const reportElement = report.element();
  await userEvent.keyboard('{Control>}/{/Control}');
  await expect.element(reportElement).not.toBeVisible();
  await userEvent.keyboard('{Control>}/{/Control}');
  await expect.element(reportElement).toBeVisible();
});

it('wraps an unbroken empty Track title within the centered composer column', async () => {
  await page.viewport(1440, 900);
  const title = '0123456789abcdef'.repeat(6);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title, leadSessionId: lead.id });
  renderDailyFixture({ initial: '/track/project', reply: request => {
    if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
    if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
    return undefined;
  } });

  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  const heading = stage.getByRole('heading', { name: title, exact: true });
  const message = stage.getByRole('combobox', { name: 'Message', exact: true });
  await expect.element(heading).toBeVisible();
  await expect.element(message).toBeVisible();
  await settle();

  const headingElement = heading.element();
  const composer = message.element().closest('[data-nc-composer]')!;
  expect(headingElement.getBoundingClientRect().right).toBeLessThanOrEqual(composer.getBoundingClientRect().right);
  expect(headingElement.scrollWidth).toBeLessThanOrEqual(headingElement.clientWidth);
});

it('opens secondary conversations in a closable drawer on an empty Track', async () => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const review = fixtureSession('project-review', 'project', { title: 'Review' });
  const track = fixtureTrack('project', { areaId: 'project-area', leadSessionId: lead.id });
  let sessions = [lead];
  const { client } = renderDailyFixture({ initial: '/track/project', reply: request => {
    if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, sessions));
    if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
    if (request.path.startsWith('/api/v1/sessions/project-review/items?')) return sessionReply(sessionPage(review));
    return undefined;
  } });
  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  const leadComposer = stage.getByRole('combobox', { name: 'Message', exact: true });
  await leadComposer.fill('/');
  await page.getByRole('option', { name: /^new / }).click();
  await userEvent.keyboard('{Enter}');

  const draft = page.getByRole('complementary', { name: 'Untitled', exact: true });
  await expect.element(draft).toBeVisible();
  await expect.element(stage).not.toBeInTheDocument();
  await draft.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(leadComposer).toBeVisible();

  sessions = [lead, review];
  await client.invalidateQueries({ queryKey: queryKeys.trackDetail(track.id) });
  await page.getByRole('button', { name: 'Conversation Review', exact: true }).click();
  const drawer = page.getByRole('complementary', { name: 'Review', exact: true });
  await expect.element(drawer).toBeVisible();
  await expect.element(stage).not.toBeInTheDocument();
  await drawer.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(leadComposer).toBeVisible();
});

it('shows Retry for a failed first report and presents the report after retrying', async () => {
  await page.viewport(390, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', leadSessionId: lead.id });
  let published = false;
  let failed = false;
  const { client } = renderDailyFixture({
    initial: '/track/project',
    prepareReport: report => {
      if (report !== null && !failed) {
        failed = true;
        throw new Error('First report preparation failed');
      }
      return prepareReportDocument(report);
    },
    reply: request => {
      if (request.path === '/api/v1/tracks/project') {
        return sessionReply(fixtureSnapshot(track, [lead], published ? fixtureReport('# Initial plan', 2) : fixtureReport()));
      }
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      return undefined;
    },
  });
  await expect.element(page.getByRole('heading', { name: 'This page becomes your living report' })).toBeVisible();
  await page.viewport(1440, 900);
  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  await expect.element(stage.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible();
  published = true;
  await client.invalidateQueries({ queryKey: queryKeys.trackDetail(track.id) });
  await expect.poll(() => failed).toBe(true);

  const report = page.getByRole('region', { name: 'Track report', exact: true });
  await expect.element(report.getByText('The report could not be loaded.')).toBeVisible();
  await expect.element(stage).not.toBeInTheDocument();
  await report.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.element(report.getByRole('heading', { name: 'Initial plan', exact: true })).toBeVisible();
});

it('keeps the blank report and the existing Lead dock usable at 390px', async () => {
  await page.viewport(390, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'New project', leadSessionId: lead.id });
  const { requests } = renderDailyFixture({
    initial: '/track/project',
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      return undefined;
    },
  });
  await expect.poll(() => document.querySelector('[data-nc-report-empty]') !== null).toBe(true);
  await expect.element(page.getByRole('heading', { name: 'This page becomes your living report' })).toBeVisible();
  await expect.element(page.getByText(/Start typing below/)).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Start with Lead' })).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'New terminal' })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Updated \d{4}-/)).not.toBeInTheDocument();
  await expect.element(page.getByText('No tools yet')).not.toBeInTheDocument();
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  expect(document.querySelector('[aria-label="Template protocol"]')).toBeNull();
  await settle();
  await page.screenshot({ path: './__screenshots__/empty-audit/track-390.png' });
  await page.getByRole('textbox', { name: 'Chat message', exact: true }).click();
  await expectBlankConversationSheet();
  await expect.element(page.getByText('Write a message…', { exact: true })).toBeVisible();
  await expect.poll(() => requests.some(request => request.path.startsWith('/api/v1/sessions/project-lead/items?'))).toBe(true);
  expect(requests.every(request => request.method === 'GET')).toBe(true);
  expect(requests.some(request => request.path === '/api/v1/templates')).toBe(false);
});

it.each(['light', 'dark'] as const)('shows the companion panel and creates a terminal on an empty-report Track in %s theme', async (theme) => {
  await page.viewport(1440, 900);
  document.documentElement.dataset.theme = theme;
  const { sockets, Socket } = workbenchSockets();
  vi.stubGlobal('WebSocket', Socket);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Blank track', leadSessionId: lead.id });
  const terminals: TerminalDto[] = [];
  const { requests } = renderDailyFixture({
    initial: '/track/project',
    themeStorage: { getItem: () => theme, setItem: () => undefined },
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      if (request.path === '/api/v1/tracks/project/terminals' && request.method === 'GET') return sessionReply([...terminals]);
      if (request.path === '/api/v1/tracks/project/terminals' && request.method === 'POST') {
        const created: TerminalDto = {
          id: `term_${terminals.length + 1}`,
          trackId: track.id,
          title: `Shell ${terminals.length + 1}`,
          cwd: '/tmp/project',
          status: 'running',
          createdAtMs: 100 + terminals.length,
        };
        terminals.push(created);
        return { status: 201, statusText: 'Created', body: created };
      }
      if (request.method === 'DELETE' && request.path.startsWith('/api/v1/tracks/project/terminals/')) {
        const id = request.path.split('/').pop();
        const index = terminals.findIndex(item => item.id === id);
        if (index >= 0) terminals.splice(index, 1);
        return { status: 204, statusText: 'No Content', body: undefined };
      }
      return undefined;
    },
  });

  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  await expect.element(stage.getByRole('combobox', { name: 'Message', exact: true })).toBeVisible();
  const panel = document.querySelector('[data-nc-panel]')!;
  expect(getComputedStyle(panel).display).not.toBe('none');
  await expect.element(page.getByRole('button', { name: /^Conversation Blank track\b/ })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'New conversation', exact: true })).toBeVisible();
  const terminalsRegion = page.getByRole('region', { name: 'Terminals', exact: true });
  const panelNewButton = terminalsRegion.getByRole('button', { name: 'New terminal', exact: true });
  await expect.element(panelNewButton).toBeVisible();
  expect(document.querySelectorAll('header button[aria-label="New terminal"]')).toHaveLength(0);
  await settle();

  await panelNewButton.click();
  await expect.poll(() => requests.filter(request => request.method === 'POST' && request.path === '/api/v1/tracks/project/terminals')).toHaveLength(1);
  await expect.poll(() => sockets).toHaveLength(1);
  act(() => sockets[0].open());
  await expect.element(page.getByRole('textbox', { name: 'Terminal input', exact: true })).toHaveFocus();
  await expect.element(stage).toBeVisible();

  await page.getByRole('button', { name: 'Hide terminal', exact: true }).click();
  await expect.element(panelNewButton).toHaveFocus();
  await expect.element(terminalsRegion.getByRole('button', { name: /^Shell 1/ })).toBeVisible();

  await terminalsRegion.getByRole('button', { name: 'Actions for Shell 1', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete terminal Shell 1', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete this terminal?' }).getByRole('button', { name: 'Delete terminal', exact: true }).click();

  await expect.element(terminalsRegion.getByRole('button', { name: /^Shell 1/ })).not.toBeInTheDocument();
  expect(getComputedStyle(panel).display).not.toBe('none');
  await expect.element(panelNewButton).toBeVisible();
});

it('returns focus to the panel New terminal button when a failed create is hidden on an empty Track', async () => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'Retry track', leadSessionId: lead.id });
  renderDailyFixture({
    initial: '/track/project',
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      if (request.path === '/api/v1/tracks/project/terminals' && request.method === 'GET') return sessionReply([]);
      if (request.path === '/api/v1/tracks/project/terminals' && request.method === 'POST') {
        return { status: 500, statusText: 'Server Error', body: { error: 'terminal unavailable' } };
      }
      return undefined;
    },
  });

  const panelNewButton = page.getByRole('region', { name: 'Terminals', exact: true }).getByRole('button', { name: 'New terminal', exact: true });
  await expect.element(panelNewButton).toBeVisible();
  await panelNewButton.click();
  await expect.element(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Hide terminal', exact: true }).click();
  await expect.element(panelNewButton).toHaveFocus();
});

it('reveals and focuses the Primary conversation beside an open file on an empty Track', async () => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'File track', leadSessionId: lead.id });
  renderDailyFixture({
    initial: '/track/project?file=README.md',
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      if (request.path.startsWith('/api/v1/tracks/project/files?path=README.md')) {
        return sessionReply({ path: 'README.md', size: 26, text: '# Readme\n\nProject guide.\n', truncated: false });
      }
      return undefined;
    },
  });

  await expect.element(page.getByText('Project guide.', { exact: true })).toBeVisible();
  const primaryRow = page.getByRole('button', { name: /^Conversation File track\b/ });
  await expect.element(primaryRow).toBeVisible();
  await primaryRow.click();

  const drawer = page.getByRole('complementary', { name: 'File track', exact: true });
  await expect.element(drawer).toBeVisible();
  await expect.element(drawer.getByRole('combobox', { name: 'Message', exact: true })).toHaveFocus();
  await expect.element(page.getByText('Project guide.', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Back to track', exact: true }).click();
  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  await expect.element(stage).toBeVisible();
  await expect.element(drawer).not.toBeInTheDocument();
});

it('preserves an implicit Lead /side draft across opening and closing a file on an empty Track', async () => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  const track = fixtureTrack('project', { areaId: 'project-area', title: 'File track', leadSessionId: lead.id });
  renderDailyFixture({
    initial: '/track/project',
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) {
        return sessionReply(sessionPage(lead, [sessionItem(lead.id, 1, 'Initial lead context.')]));
      }
      if (request.path.startsWith('/api/v1/tracks/project/files/search?')) {
        return sessionReply({ paths: ['README.md'], truncated: false });
      }
      if (request.path.startsWith('/api/v1/tracks/project/files?path=README.md')) {
        return sessionReply({ path: 'README.md', size: 26, text: '# Readme\n\nProject guide.\n', truncated: false });
      }
      return undefined;
    },
  });

  const stage = page.getByRole('region', { name: 'Lead', exact: true });
  await expect.element(stage.getByText('Initial lead context.', { exact: true })).toBeVisible();
  await stage.getByRole('combobox', { name: 'Message', exact: true }).fill('/side ');
  await userEvent.keyboard('{Enter}');

  const sidePane = page.getByRole('region', { name: 'Side conversation · Codex', exact: true });
  await expect.element(sidePane).toBeVisible();
  const sideComposer = sidePane.getByRole('combobox', { name: 'Message', exact: true });
  await sideComposer.fill('Side note to preserve');
  await expect.element(sideComposer).toHaveTextContent('Side note to preserve');
  const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), ch => ch.charCodeAt(0));
  const clipboard = new DataTransfer();
  clipboard.items.add(new File([pngBytes], 'side.png', { type: 'image/png' }));
  fireEvent(sideComposer.element(), new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  await expect.poll(() => sidePane.element().querySelectorAll('[data-nc-attachments] img').length).toBe(1);

  await userEvent.keyboard('{Control>}p{/Control}');
  await page.getByRole('option', { name: 'README.md', exact: true }).click();
  await expect.element(page.getByText('Project guide.', { exact: true })).toBeVisible();
  await expect.element(sidePane).toBeVisible();
  await expect.element(sidePane.getByRole('combobox', { name: 'Message', exact: true })).toHaveTextContent('Side note to preserve');
  expect(sidePane.element().querySelectorAll('[data-nc-attachments] img')).toHaveLength(1);

  await page.getByRole('button', { name: 'Back to track', exact: true }).click();
  await expect.element(stage).toBeVisible();
  await expect.element(sidePane).toBeVisible();
  await expect.element(sidePane.getByRole('combobox', { name: 'Message', exact: true })).toHaveTextContent('Side note to preserve');
  expect(sidePane.element().querySelectorAll('[data-nc-attachments] img')).toHaveLength(1);
});

it('hides New conversation and disables an open draft on a closed empty Track, restoring both on reopen', async () => {
  await page.viewport(1440, 900);
  const lead = fixtureSession('project-lead', 'project', { title: 'Lead', isLead: true });
  let track = fixtureTrack('project', { areaId: 'project-area', title: 'Closed blank track', leadSessionId: lead.id, closedAtMs: null });
  const { requests } = renderDailyFixture({
    initial: '/track/project',
    reply: request => {
      if (request.path === '/api/v1/tracks/project' && request.method === 'GET') return sessionReply(fixtureSnapshot(track, [lead]));
      if (request.path === '/api/v1/tracks/project' && request.method === 'PATCH') {
        const body = request.body as { closed?: boolean };
        track = { ...track, closedAtMs: body.closed ? 500 : null };
        return sessionReply(track);
      }
      if (request.path.startsWith('/api/v1/sessions/project-lead/items?')) return sessionReply(sessionPage(lead));
      return undefined;
    },
  });

  const newConversation = page.getByRole('button', { name: 'New conversation', exact: true });
  await expect.element(newConversation).toBeVisible();
  await newConversation.click();
  const draft = page.getByRole('complementary', { name: 'Untitled', exact: true });
  const draftComposer = draft.getByRole('combobox', { name: 'Message', exact: true });
  await draftComposer.fill('Pending draft');

  await page.getByRole('button', { name: 'Track actions for Closed blank track', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
  await expect.element(draftComposer).toHaveAttribute('aria-disabled', 'true');
  await expect.element(draft.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await draft.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(newConversation).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: /^Conversation Closed blank track\b/ })).toBeVisible();
  expect(requests.filter(request => request.method === 'POST' && request.path === '/api/v1/tracks/project/sessions')).toEqual([]);

  await page.getByRole('button', { name: 'Track actions for Closed blank track', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Reopen', exact: true }).click();
  await expect.element(newConversation).toBeVisible();
});
