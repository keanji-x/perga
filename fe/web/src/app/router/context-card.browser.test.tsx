import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { commands, page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../styles/entry.css';
import { IconButton } from '../../ui/button/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { DepthFeedback } from '../../ui/motion/depth-feedback.tsx';
import type { ReportTaskRow } from '../../../../core/domain/track-task-inventory.ts';
import { ChatList } from '../../features/chat/list/public.tsx';
import { RecentFiles } from '../../features/files/recent-files/public.tsx';
import { terminalFixture, renderPage, track } from '../../features/track/page/test-fixtures.tsx';

afterEach(() => { cleanup(); document.body.replaceChildren(); });
const task = (blockId: string, status: string, workerCardId: string | null): ReportTaskRow => ({
  blockId, key: blockId, state: 'ready', declaration: null, status, statusDetail: null,
  kind: 'codex', workerCardId, pendingReason: null,
});

it('keeps execution details and related entries in one card with single-line rows', async () => {
  await page.viewport(1400, 900);
  const openTask = vi.fn(); const openCard = vi.fn(); const deleteCard = vi.fn();
  const openFile = vi.fn(); const openChat = vi.fn();
  renderPage({
    track: track({ cards: { worker: 'input' } }),
    terminals: [terminalFixture({ id: 'server', title: 'Development server' })],
    tasks: [task('Review layout', 'running', 'worker'), task('Finished review', 'done', null)],
    onOpenTask: openTask, onOpenCard: openCard, onDeleteCard: deleteCard,
    conversationList: <ChatList context cards={{}} showTrack={false} onOpen={openChat} conversations={[
      { id: 'planner', provider: 'codex', trackId: 'w1', title: 'Planner', isLead: false, kind: 'agent', state: 'idle', updatedAt: 1 },
    ]} />,
    recentFiles: <RecentFiles inline paths={['docs/notes.md']} onOpen={openFile} />,
  });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  expect(root.children).toHaveLength(1);
  const module = root.querySelector<HTMLElement>('[data-nc-module="work"]')!;
  const frame = module.parentElement!;
  expect(getComputedStyle(frame).paddingTop).toBe('8px');
  expect(getComputedStyle(frame).paddingInlineStart).toBe('8px');
  const progress = root.querySelector<HTMLElement>('section[aria-label="Progress"]')!;
  expect(progress.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  expect(progress.getBoundingClientRect().top - root.querySelector('section[aria-label="Conversations"]')!.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
  await userEvent.click(progress.querySelector('button[aria-expanded]')!);
  const conversationHeading = root.querySelector('section[aria-label="Conversations"] h2')!;
  expect(getComputedStyle(conversationHeading)).toMatchObject({
    fontSize: '10.5px', lineHeight: '16px', fontWeight: '500', textTransform: 'uppercase',
  });
  expect(conversationHeading.parentElement!.getBoundingClientRect().height).toBe(24);
  expect([...root.querySelectorAll('section[aria-label]')].map(section => section.getAttribute('aria-label')))
    .toEqual(['Conversations', 'Progress', 'Terminals', 'Related']);
  expect(root.querySelector('[data-nc-row="tool:worker"]')).toBeNull();
  const work = root.querySelector<HTMLElement>('[data-nc-row="task:Review layout"]')!;
  expect(work.getBoundingClientRect().height).toBe(27);
  expect(work.querySelectorAll('[data-nc-status]')).toHaveLength(1);
  expect(work.querySelector<HTMLElement>('[data-nc-status]')!.closest<HTMLElement>('[data-nc-inventory-metadata]')!.getBoundingClientRect().width).toBeLessThanOrEqual(1);
  await userEvent.click(work.querySelector<HTMLButtonElement>('[data-nc-row-action="reveal-block"]')!);
  expect(openTask).toHaveBeenCalledWith('Review layout');
  const terminal = root.querySelector<HTMLElement>('[data-nc-row="tool:server"]')!;
  await userEvent.click(terminal.querySelector<HTMLButtonElement>('[data-nc-row-action="open-card"]')!);
  expect(openCard).toHaveBeenCalledWith('server');
  const menu = page.getByRole('button', { name: 'Actions for Development server' });
  await menu.click();
  await page.getByRole('menuitem', { name: 'Delete terminal Development server', exact: true }).click();
  expect(deleteCard).toHaveBeenCalledWith('server', {
    kind: 'anchor', anchor: { ref: { current: terminal } }, unavailable: 'surface-center',
  });
  await page.getByRole('button', { name: 'Conversation Planner', exact: true }).click();
  expect(openChat).toHaveBeenCalledOnce();
  const related = root.querySelector<HTMLElement>('section[aria-label="Related"]')!;
  expect(related.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  await userEvent.click(related.querySelector('button[aria-expanded]')!);
  await page.getByRole('button', { name: 'Open docs/notes.md', exact: true }).click();
  expect(openFile).toHaveBeenCalledWith('docs/notes.md');
  expect(related.querySelector('button[aria-expanded]')!.getBoundingClientRect().height).toBe(24);
  expect(related.querySelector('li button')!.getBoundingClientRect().height).toBe(27);
  await page.getByRole('button', { name: 'Finished review', exact: true }).click();
  expect(openTask).toHaveBeenLastCalledWith('Finished review');
});

it('retains finished-worker activity and standalone failure inside folded progress', async () => {
  await page.viewport(1400, 900);
  renderPage({ track: track({ cards: { worker: 'input' } }),
    terminals: [terminalFixture({ id: 'failed', title: 'Build log', status: 'failed' })],
    tasks: [task('Confirm result', 'done', 'worker')],
  });
  const attention = document.querySelector<HTMLElement>('section[aria-label="Progress"]')!;
  expect(attention.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  await userEvent.click(attention.querySelector('button[aria-expanded]')!);
  expect([...attention.querySelectorAll('[data-nc-row]')].map(row => row.getAttribute('data-nc-row')))
    .toEqual(['task:Confirm result']);
  expect([...document.querySelectorAll('[data-nc-terminal-inventory] [data-nc-row]')].map(row => row.getAttribute('data-nc-row'))).toEqual(['tool:failed']);
  expect(attention.querySelectorAll('details')).toHaveLength(0);
  expect(page.getByRole('button', { name: 'Build log', exact: true }).element().getAttribute('aria-description')).toBe('session failed');
});

it.each([
  ['needs_input', 'attention', 'Needs input'],
  ['errored', 'failed', 'Needs repair'],
] as const)('shows unanchored %s in folded and expanded Progress', async (phase, state, description) => {
  await page.viewport(1400, 900);
  renderPage({ tasks: [task('Unanchored work', phase, null)] });
  const progress = page.getByRole('region', { name: 'Progress', exact: true });
  const toggle = progress.getByRole('button', { name: 'Progress', exact: true });
  await expect.element(toggle).toHaveAccessibleDescription(description);
  const indicator = document.getElementById(toggle.element().getAttribute('aria-describedby')!)!;
  expect(indicator.querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity')).toBe(state);
  await toggle.click();
  const row = progress.getByRole('button', { name: 'Unanchored work', exact: true });
  await expect.element(row).toHaveAttribute('data-nc-companion-activity', state);
  expect(row.element().querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity')).toBe(state);
});

it('bounds long work and context lists while keeping the last entry operable', async () => {
  await page.viewport(1400, 900);
  const openTask = vi.fn();
  renderPage({ tasks: Array.from({ length: 40 }, (_, index) => task(`Task ${index}`, 'running', null)), onOpenTask: openTask,
    recentFiles: <RecentFiles inline paths={Array.from({ length: 30 }, (_, index) => `file-${index}.md`)} onOpen={vi.fn()} /> });
  const panel = document.querySelector<HTMLElement>('[data-nc-panel]')!;
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const list = document.querySelector<HTMLElement>('[data-nc-work-inventory] ul')!;
  expect(getComputedStyle(list).overflowY).toBe('auto');
  expect(list.clientHeight).toBeLessThanOrEqual(224);
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  list.scrollTop = list.scrollHeight;
  await page.getByRole('button', { name: 'Task 39', exact: true }).click();
  expect(openTask).toHaveBeenCalledWith('Task 39');
  await page.getByRole('button', { name: 'Related', exact: true }).click();
  expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
  const files = document.querySelector<HTMLElement>('[data-nc-recent-files]')!;
  expect(getComputedStyle(files.parentElement!).overflowY).toBe('visible');
  await page.getByRole('button', { name: 'Open file-29.md', exact: true }).click();
});

it('keeps empty groups hidden while retaining the single card-level creation action', async () => {
  await page.viewport(1400, 900);
  renderPage({ cardsAction: <button type="button">New</button>, tasks: [task('Old task', 'done', null)],
    recentFiles: <RecentFiles inline paths={['notes.md']} onOpen={vi.fn()} /> });
  const root = document.querySelector('[data-nc-desktop-panel]')!;
  expect(root.querySelector('section[aria-label="Current"]')).toBeNull();
  expect(root.querySelector('section[aria-label="Needs attention"]')).toBeNull();
  const creation = page.getByRole('button', { name: 'New', exact: true });
  await creation.click();
  expect(root.querySelectorAll('button[aria-expanded="false"]')).toHaveLength(3);
});

it('preserves selection while focusing a conversation', async () => {
  await page.viewport(1400, 900);
  renderPage({ conversationContextList: <ChatList context cards={{}} showTrack={false} activeId="planner" onOpen={vi.fn()} conversations={[
      { id: 'planner', provider: 'codex', trackId: 'w1', title: 'Planner', isLead: false, kind: 'agent', state: 'idle', updatedAt: 1 },
    ]} />,
  });
  const conversation = page.getByRole('button', { name: 'Conversation Planner', exact: true }).element() as HTMLButtonElement;
  conversation.focus();
  await userEvent.keyboard('{Tab}');
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(document.activeElement).toBe(conversation);
  const probe = document.createElement('div'); probe.style.backgroundColor = 'var(--selection-hover-bg)';
  document.body.append(probe);
  expect(getComputedStyle(conversation.parentElement!).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
  expect(getComputedStyle(conversation).outlineStyle).not.toBe('none');
  probe.remove();
});

it('pins conversations first with a persistent creation action and does not repeat them in status groups', async () => {
  await page.viewport(1400, 900);
  const create = vi.fn();
  renderPage({ onStartConversation: create,
    tasks: [task('Review result', 'needs_input', null)],
    conversationContextList: <ChatList context cards={{ planner: 'input' }} showTrack={false} onOpen={vi.fn()} conversations={[
      { id: 'planner', provider: 'codex', trackId: 'w1', title: 'Planner', isLead: false, kind: 'agent', state: 'running', updatedAt: 1 },
    ]} />,
  });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  const groups = [...root.querySelectorAll('section[aria-label]')];
  expect(groups.map(group => group.getAttribute('aria-label'))).toEqual(['Conversations', 'Progress', 'Terminals']);
  const button = page.getByRole('button', { name: 'New conversation', exact: true }).element() as HTMLButtonElement;
  await userEvent.hover(document.body);
  expect(button.checkVisibility({ checkOpacity: true })).toBe(true);
  await userEvent.click(button);
  expect(create).toHaveBeenCalledOnce();
  expect(root.querySelectorAll('[aria-label="Conversation Planner"]')).toHaveLength(1);
  expect(groups[0].querySelector('[data-nc-activity="attention"]')).not.toBeNull();
  expect(root.querySelector('[data-nc-work-inventory]')!.textContent).not.toContain('Planner');
  expect(root.querySelector('[data-nc-work-inventory] button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
});

it('aligns the companion headings, labels, statuses, and actions on the shared grid', async () => {
  await page.viewport(1400, 900);
  renderPage({ onStartConversation: vi.fn(), onMarkAllConversationsRead: vi.fn(), onDeleteCard: vi.fn(),
    cardsAction: <IconButton label="New terminal" variant="ghost" size="sm" icon={<Icon name="plus" size="sm" />} />,
    tasks: [task('Active', 'running', null), task('Old', 'done', null)],
    terminals: [terminalFixture({ id: 'server', title: 'Server' })],
    track: track({ cards: { server: 'working' }, activitySources: [{ id: 'ask', state: 'attention', kind: 'ask', label: 'Reviewer',
      reason: 'Waiting for input', target: { kind: 'conversation', sessionId: 'planner' } }] }),
    onRevealActivitySource: vi.fn(),
    conversationList: <ChatList context cards={{ planner: 'working' }} onOpen={vi.fn()} conversations={[
      { id: 'planner', provider: 'codex', trackId: 'w1', title: 'Planner', kind: 'agent', state: 'idle', updatedAt: 2 },
      { id: 'old', provider: 'codex', trackId: 'w1', title: 'Old planner', kind: 'agent', state: 'idle', updatedAt: 1, archivedAt: 1 },
    ]} />,
    recentFiles: <RecentFiles inline paths={['notes.md']} onOpen={vi.fn()} /> });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  const center = (element: Element) => { const box = element.getBoundingClientRect(); return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 }; };
  const plus = page.getByRole('button', { name: 'New conversation', exact: true }).element();
  expect(plus.getBoundingClientRect().width).toBe(18);
  expect(plus.getBoundingClientRect().height).toBe(18);
  expect(getComputedStyle(plus).borderRadius).toBe('8px');
  expect(center(plus).y).toBeCloseTo(center(plus.closest('section')!.querySelector('h2')!.parentElement!).y, 2);
  const axis = center(plus.querySelector('svg')!).x;
  const tools = page.getByRole('button', { name: 'New terminal', exact: true }).element();
  expect(tools.querySelector('svg')!.getBoundingClientRect().width).toBe(14);
  expect(center(tools.querySelector('svg')!).y).toBeCloseTo(center(tools.closest('section[aria-label="Terminals"]')!.querySelector('h2')!.parentElement!).y, 2);
  const workbenchToggle = page.getByRole('button', { name: 'Terminals', exact: true }).element();
  expect(center(workbenchToggle.querySelector('[data-nc-spring-rotation] svg')!).x).toBeCloseTo(axis, 2);
  const markRead = page.getByRole('button', { name: 'Mark all read', exact: true }).element();
  expect(center(tools.querySelector('svg')!).x).toBeCloseTo(center(markRead.querySelector('svg')!).x, 2);
  const progressToggle = document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!;
  const archived = page.getByRole('region', { name: 'Archived conversations', exact: true });
  const archivedToggle = archived.getByRole('button', { name: 'Archived conversations' }).element();
  expect(page.getByRole('button', { name: 'Active conversations', exact: true }).query()).toBeNull();
  expect(archivedToggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById(archivedToggle.getAttribute('aria-controls')!)?.hidden).toBe(true);
  const relatedToggle = page.getByRole('button', { name: 'Related', exact: true }).element();
  const needs = page.getByRole('region', { name: 'Needs you', exact: true });
  const needsButton = needs.getByRole('button', { name: 'Reviewer Waiting for input' }).element();
  const needsArrow = needsButton.lastElementChild!.querySelector('svg')!;
  const rule = getComputedStyle(needs.element(), '::before');
  expect(rule.insetInlineStart).toBe('-4px');
  expect(rule.inlineSize).toBe('2px');
  const needsIcon = needsButton.firstElementChild!.querySelector('svg')!;
  expect(needsIcon.getAttribute('aria-hidden')).toBe('true');
  expect(needsIcon.getBoundingClientRect().width).toBe(14);
  const conversation = root.querySelector<HTMLElement>('section[aria-label="Conversations"]')!;
  const progress = root.querySelector<HTMLElement>('[data-nc-work-inventory] section[aria-label="Progress"]')!;
  const statusAxis = center(markRead).x;
  const collapsedStatus = document.getElementById(progressToggle.getAttribute('aria-describedby')!)!;
  expect(collapsedStatus.getBoundingClientRect().width).toBe(18);
  expect(center(collapsedStatus).x).toBeCloseTo(statusAxis, 2);
  const title = conversation.querySelector('h2')!;
  const archivedTitle = archived.getByText('Archived · 1').element();
  for (const eyebrow of [archivedTitle, progress.querySelector('h2')!, root.querySelector('section[aria-label="Related"] h2')!,
    needs.getByText('Needs you').element()]) {
    expect(eyebrow.getBoundingClientRect().left).toBeCloseTo(title.getBoundingClientRect().left, 2);
    expect(getComputedStyle(eyebrow)).toMatchObject({
      fontFamily: getComputedStyle(title).fontFamily, fontSize: '10.5px', lineHeight: '16px',
      textTransform: 'uppercase', fontVariantNumeric: 'tabular-nums',
    });
  }
  for (const action of [archivedToggle.querySelector('svg')!, progressToggle.querySelector('svg')!,
    relatedToggle.querySelector('svg')!, needsArrow]) {
    expect(center(action).x).toBeCloseTo(axis, 2);
  }
  await userEvent.hover(needsButton);
  expect(needsArrow.checkVisibility({ checkOpacity: true })).toBe(true);
  await userEvent.click(archivedToggle);
  await expect.element(archived.getByRole('button', { name: 'Conversation Old planner' })).toBeVisible();
  await userEvent.click(archivedToggle);
  await userEvent.click(progressToggle);
  await userEvent.click(relatedToggle);
  const menu = page.getByRole('button', { name: 'Actions for Server', exact: true }).element();
  expect(center(menu.querySelector('svg')!).x).toBeCloseTo(axis, 2);

  const conversationRow = page.getByRole('button', { name: 'Conversation Planner, working' }).element();
  const workRow = page.getByRole('button', { name: 'Active', exact: true }).element();
  const terminalRow = page.getByRole('button', { name: 'Server Working', exact: true }).element();
  const relatedRow = page.getByRole('button', { name: 'Open notes.md' }).element();
  const [icon, label] = [...conversationRow.children];
  for (const row of [conversationRow, workRow, terminalRow, relatedRow, needsButton]) {
    expect(row.getBoundingClientRect().height).toBe(27);
    expect(getComputedStyle(row).fontSize).toBe('12.5px');
    const rowLabel = row.children[1];
    expect(rowLabel.getBoundingClientRect().left).toBeCloseTo(label.getBoundingClientRect().left, 2);
    expect(center(row.firstElementChild!).x).toBeCloseTo(center(icon).x, 2);
    if (row !== relatedRow) {
      const activity = row.querySelector('[data-nc-activity]:not([data-nc-inventory-metadata] *)')!;
      expect(activity.parentElement!.getBoundingClientRect().width).toBe(18);
      expect(center(activity.parentElement!).x).toBeCloseTo(statusAxis, 2);
    }
  }
  expect(progress.getBoundingClientRect().top - conversation.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
  const work = root.querySelector<HTMLElement>('[data-nc-module="work"]')!;
  const related = root.querySelector<HTMLElement>('section[aria-label="Related"]')!;
  const workbench = root.querySelector<HTMLElement>('section[aria-label="Terminals"]')!;
  expect(workbench.getBoundingClientRect().top - work.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
  expect(related.getBoundingClientRect().top - workbench.querySelector('[data-nc-terminal-inventory]')!.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
});

it('does not leave an empty work spacer between conversations and related content', async () => {
  await page.viewport(1400, 900);
  renderPage({ onStartConversation: vi.fn(), recentFiles: <RecentFiles inline paths={['notes.md']} onOpen={vi.fn()} /> });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  const conversation = root.querySelector<HTMLElement>('section[aria-label="Conversations"]')!;
  const related = root.querySelector<HTMLElement>('section[aria-label="Related"]')!;
  const workbench = root.querySelector<HTMLElement>('section[aria-label="Terminals"]')!;
  expect(workbench.getBoundingClientRect().top - conversation.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
  expect(workbench.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  expect(related.getBoundingClientRect().top - workbench.getBoundingClientRect().bottom).toBeCloseTo(14, 2);
});


it('keeps recent files readable in single-line related entries', async () => {
  await page.viewport(1400, 900);
  const path = 'docs/a-long-directory/context-card-information-and-layout-notes.md';
  const openFile = vi.fn();
  renderPage({ recentFiles: <RecentFiles inline paths={[path]} onOpen={openFile} />,
  });
  await page.getByRole('button', { name: 'Related', exact: true }).click();
  const file = page.getByRole('button', { name: `Open ${path}`, exact: true }).element();
  for (const [row, relation] of [[file, 'Recent']] as const) {
    const metadata = [...row.querySelectorAll('span')].find(span => span.textContent === relation)!;
    expect(metadata).toBeDefined();
    expect(metadata.getBoundingClientRect().height).toBe(16);
    expect(row.getBoundingClientRect().height).toBe(27);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    const label = row.children[1].firstElementChild!;
    expect(label.getBoundingClientRect().width).toBeGreaterThan(100);
    expect(label.getBoundingClientRect().right).toBeLessThan(metadata.getBoundingClientRect().left);
  }
  expect(file.querySelector('svg')!.classList.contains('lucide-file')).toBe(true);
  expect(file.getAttribute('title')).toContain(path);
  await userEvent.click(file); expect(openFile).toHaveBeenCalledWith(path);
});

it('distinguishes duplicate recent filenames with a single-line prefix in Related', async () => {
  await page.viewport(1400, 900);
  const paths = [
    'runs/v3605/tracking.md',
    'runs/v3606/tracking.md',
    'docs/a/notes/research-notes.md',
    'docs/b/notes/research-notes.md',
    'docs/15-raw-material-research-notes.md',
  ];
  const openFile = vi.fn();
  renderPage({ recentFiles: <RecentFiles inline paths={paths} onOpen={openFile} /> });
  await page.getByRole('button', { name: 'Related', exact: true }).click();
  const expected = [
    ['runs/v3605/tracking.md', 'v3605/tracking.md'],
    ['runs/v3606/tracking.md', 'v3606/tracking.md'],
    ['docs/a/notes/research-notes.md', 'a/notes/research-notes.md'],
    ['docs/b/notes/research-notes.md', 'b/notes/research-notes.md'],
    ['docs/15-raw-material-research-notes.md', '15-raw-material-research-notes.md'],
  ] as const;
  for (const [path, text] of expected) {
    const row = page.getByRole('button', { name: `Open ${path}`, exact: true }).element();
    const name = row.children[1].firstElementChild!;
    const suffix = [...row.querySelectorAll('span')].find(span => span.textContent === 'Recent')!;
    expect(name.textContent).toBe(text);
    expect(row.getBoundingClientRect().height).toBe(27);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    expect(name.getBoundingClientRect().right).toBeLessThan(suffix.getBoundingClientRect().left);
  }
  await page.getByRole('button', { name: 'Open runs/v3606/tracking.md', exact: true }).click();
  expect(openFile).toHaveBeenCalledWith('runs/v3606/tracking.md');
});

it('keeps distinguishing prefixes, basenames, four-way collisions, repeated spaces, and escaped line breaks on single lines at 240px', async () => {
  await page.viewport(1000, 900);
  const openFile = vi.fn();
  const paths = [
    'runs/experiment-machine-learning-evaluation-3605/tracking.md',
    'runs/experiment-machine-learning-evaluation-3606/tracking.md',
    'runs/20261229-181401/run.md',
    'runs/20261229-181402/run.md',
    'team-a-experiment-evaluation-3605/report.md',
    'team-a-experiment-evaluation-3606/report.md',
    'team-a-archive-evaluation-3605/report.md',
    'team-a-archive-evaluation-3606/report.md',
    'alpha-completely-different-experiment-directory/notes.md',
    'beta-totally-unrelated-evaluation-directory/notes.md',
    'run 1/log.md',
    'run  1/log.md',
    'a\nb/spec.md',
    'a\\nb/spec.md',
  ];
  renderPage({ recentFiles: <RecentFiles inline paths={paths} onOpen={openFile} /> });
  const aside = document.querySelector<HTMLElement>('[data-nc-panel]')!;
  aside.parentElement!.style.setProperty('--panel-rest-span', '240px');
  expect(aside.getBoundingClientRect().width).toBeCloseTo(240, 1);
  await page.getByRole('button', { name: 'Related', exact: true }).click();

  for (const [path, expectedPrefix, expectedName] of [
    ['runs/experiment-machine-learning-evaluation-3605/tracking.md', '…3605', 'tracking.md'],
    ['runs/experiment-machine-learning-evaluation-3606/tracking.md', '…3606', 'tracking.md'],
    ['runs/20261229-181401/run.md', '…181401', 'run.md'],
    ['runs/20261229-181402/run.md', '…181402', 'run.md'],
    ['team-a-experiment-evaluation-3605/report.md', '…exp…3605', 'report.md'],
    ['team-a-experiment-evaluation-3606/report.md', '…exp…3606', 'report.md'],
    ['team-a-archive-evaluation-3605/report.md', '…arc…3605', 'report.md'],
    ['team-a-archive-evaluation-3606/report.md', '…arc…3606', 'report.md'],
  ] as const) {
    const row = page.getByRole('button', { name: `Open ${path}`, exact: true }).element();
    const disambiguated = row.children[1].firstElementChild!.firstElementChild!;
    const [prefixEl, separatorEl, basenameEl] = [...disambiguated.children] as HTMLElement[];
    expect(prefixEl.textContent).toBe(expectedPrefix);
    expect(prefixEl.scrollWidth).toBeLessThanOrEqual(prefixEl.clientWidth);
    expect(separatorEl.textContent).toBe('/');
    expect(basenameEl.textContent).toBe(expectedName);
    expect(basenameEl.getBoundingClientRect().width).toBeGreaterThan(24);
    expect(row.getBoundingClientRect().height).toBe(27);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  }

  for (const path of [
    'alpha-completely-different-experiment-directory/notes.md',
    'beta-totally-unrelated-evaluation-directory/notes.md',
  ]) {
    const row = page.getByRole('button', { name: `Open ${path}`, exact: true }).element();
    const disambiguated = row.children[1].firstElementChild!.firstElementChild!;
    const [prefixEl, separatorEl, basenameEl] = [...disambiguated.children] as HTMLElement[];
    expect(prefixEl.getBoundingClientRect().width).toBeGreaterThan(25);
    expect(separatorEl.textContent).toBe('/');
    expect(separatorEl.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(basenameEl.getBoundingClientRect().width).toBeGreaterThan(30);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  }

  const singleSpacePrefix = document.querySelector<HTMLButtonElement>('button[aria-label="Open run 1/log.md"]')!
    .children[1].firstElementChild!.firstElementChild!.firstElementChild as HTMLElement;
  const doubleSpacePrefix = document.querySelector<HTMLButtonElement>('button[aria-label="Open run  1/log.md"]')!
    .children[1].firstElementChild!.firstElementChild!.firstElementChild as HTMLElement;
  expect(getComputedStyle(singleSpacePrefix).whiteSpace).toBe('pre');
  expect(doubleSpacePrefix.getBoundingClientRect().width).toBeGreaterThan(singleSpacePrefix.getBoundingClientRect().width);

  const newlineRow = [...document.querySelectorAll<HTMLButtonElement>('[data-nc-recent-files] button')]
    .find(button => button.getAttribute('aria-label') === 'Open a\nb/spec.md')!;
  const escapedBackslashRow = [...document.querySelectorAll<HTMLButtonElement>('[data-nc-recent-files] button')]
    .find(button => button.getAttribute('aria-label') === 'Open a\\nb/spec.md')!;
  const newlinePrefix = newlineRow.children[1].firstElementChild!.firstElementChild!.firstElementChild as HTMLElement;
  const escapedBackslashPrefix = escapedBackslashRow.children[1].firstElementChild!.firstElementChild!.firstElementChild as HTMLElement;
  expect(newlinePrefix.textContent).toBe('a\\nb');
  expect(escapedBackslashPrefix.textContent).toBe('a\\\\nb');
  expect(newlineRow.getBoundingClientRect().height).toBe(27);
  expect(escapedBackslashRow.getBoundingClientRect().height).toBe(27);
  await userEvent.click(newlineRow);
  expect(openFile).toHaveBeenCalledWith('a\nb/spec.md');
});


it('keeps Planner-managed execution folded without presenting worker failure as a user task', async () => {
  await page.viewport(1400, 900);
  const openTask = vi.fn();
  renderPage({ onStartConversation: vi.fn(), onOpenTask: openTask,
    tasks: [task('Check layout', 'failed', 'worker'), task('Update tokens', 'running', null)],
    track: track({ cards: { worker: 'failed' } }),
    conversationContextList: <ChatList context cards={{}} showTrack={false} onOpen={vi.fn()} conversations={[
      { id: 'planner', provider: 'codex', trackId: 'w1', title: 'Planner', isLead: false, kind: 'agent', state: 'idle', updatedAt: 1 },
    ]} />,
  });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  expect(root.querySelector('section[aria-label="Needs attention"]')).toBeNull();
  expect(root.querySelector('section[aria-label="Current"]')).toBeNull();
  const progress = root.querySelector<HTMLElement>('section[aria-label="Progress"]')!;
  expect(progress).toBeDefined(); expect(progress.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('false');
  await expect.element(page.getByRole('button', { name: 'Conversation Planner', exact: true })).toBeVisible();
  expect(root.querySelector('[data-nc-row="tool:worker"]')).toBeNull();
  expect(root.querySelector('[data-nc-row="task:Check layout"]')).toBeNull();
  await userEvent.click(progress.querySelector('button[aria-expanded]')!);
  const row = root.querySelector<HTMLElement>('[data-nc-row="task:Check layout"]')!;
  expect(row.checkVisibility()).toBe(true);
  expect(row.querySelector('button')!.getAttribute('aria-description')).toBe('failed');
  await userEvent.click(row.querySelector('button')!);
  expect(openTask).toHaveBeenCalledWith('Check layout');
});


it.each([
  ['failed', 'Execution failed'],
  ['input', 'Execution awaiting input'],
] as const)('describes background %s without turning it into a user request', async (activity, description) => {
  await page.viewport(1400, 900);
  renderPage({ track: track({ cards: { worker: activity } }),
    tasks: [task('Inspect layout', 'done', 'worker')],
  });
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const row = document.querySelector('[data-nc-row="task:Inspect layout"]')!;
  const control = row.querySelector<HTMLButtonElement>('[data-nc-row-action="reveal-block"]')!;
  await expect.element(page.getByRole('button', { name: `Inspect layout ${description}`, exact: true })).toBeVisible();
  expect(control.getAttribute('aria-description')).toBe('done');
  expect(row.querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity')).toBe(activity === 'input' ? 'attention' : 'failed');
  expect(row.textContent).not.toMatch(/Needs attention|Needs input/);
});


it('bounds long conversation and progress lists independently while retaining headers and last-row actions', async () => {
  await page.viewport(1400, 1000);
  const openChat = vi.fn(); const openTask = vi.fn();
  renderPage({ onStartConversation: vi.fn(), onOpenTask: openTask,
    tasks: Array.from({ length: 30 }, (_, index) => task(`Work ${index}`, 'running', `worker-${index}`)),
    conversationContextList: <ChatList context cards={{}} showTrack={false} onOpen={openChat} conversations={
      Array.from({ length: 30 }, (_, index) => ({ id: `chat-${index}`, provider: 'codex' as const, trackId: 'w1',
        title: `Discussion ${index}`, isLead: false, kind: 'agent' as const, state: 'idle' as const, updatedAt: index }))
    } />,
  });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  const chats = root.querySelector<HTMLElement>('section[aria-label="Conversations"] ul')!.parentElement!;
  expect(chats.clientHeight).toBe(320);
  const workbench = page.getByRole('button', { name: 'Terminals', exact: true }).element();
  const workspaceTop = workbench.getBoundingClientRect().top;
  expect(chats.scrollHeight).toBeGreaterThan(chats.clientHeight);
  const header = page.getByRole('button', { name: 'New conversation', exact: true }).element();
  const top = header.getBoundingClientRect().top;
  await page.getByRole('button', { name: 'Conversation Discussion 0', exact: true }).click();
  expect(openChat).toHaveBeenCalledOnce();
  expect(header.getBoundingClientRect().top).toBeCloseTo(top, 2);
  expect(workbench.getBoundingClientRect().top).toBeCloseTo(workspaceTop, 2);
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const progress = root.querySelector<HTMLElement>('[data-nc-work-inventory] ul')!;
  expect(progress.clientHeight).toBeLessThanOrEqual(224);
  expect(progress.scrollHeight).toBeGreaterThan(progress.clientHeight);
  const last = page.getByRole('button', { name: 'Work 29', exact: true }).element() as HTMLButtonElement;
  await userEvent.keyboard('{Tab}');
  last.focus();
  expect(document.activeElement).toBe(last);
  expect(last.matches(':focus-visible')).toBe(true);
  expect(progress.scrollTop).toBeGreaterThan(0);
  const focusedStyle = getComputedStyle(last);
  expect(focusedStyle.outlineStyle).toBe('solid');
  expect(parseFloat(focusedStyle.outlineWidth)).toBeGreaterThan(0);
  const ringExtent = parseFloat(focusedStyle.outlineWidth) + parseFloat(focusedStyle.outlineOffset);
  expect(last.getBoundingClientRect().left - ringExtent).toBeGreaterThanOrEqual(progress.getBoundingClientRect().left);
  expect(last.getBoundingClientRect().right + ringExtent).toBeLessThanOrEqual(progress.getBoundingClientRect().right);
  expect(last.getBoundingClientRect().bottom + ringExtent).toBeLessThanOrEqual(progress.getBoundingClientRect().bottom);
  await userEvent.keyboard('{Enter}');
  expect(openTask).toHaveBeenCalledWith('Work 29');
});

it('shows a compact real status and keeps finished work after newer running work', async () => {
  await page.viewport(1400, 900);
  const execution = (id: string, status: string, createdAtMs: number) => ({
    sessionId: id, workerCardId: id, status, label: status, statusDetail: null, blockingReason: null,
    runCount: 1, createdAtMs, finishedAtMs: null,
  });
  renderPage({ tasks: [
    { ...task('Earlier work', 'running', 'old'), execution: execution('old', 'running', 100) },
    { ...task('Latest work', 'running', 'new'), execution: execution('new', 'running', 200) },
    { ...task('Finished work', 'done', 'done'), execution: execution('done', 'done', 999) },
  ] });
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const rows = [...document.querySelectorAll('[data-nc-work-inventory] [data-nc-row]')];
  expect(rows.map(row => row.getAttribute('data-nc-row'))).toEqual(['task:Latest work', 'task:Earlier work', 'task:Finished work']);
  expect(rows.map(row => row.querySelector('button > span:last-child [data-nc-activity]')?.getAttribute('data-nc-activity')))
    .toEqual(['working', 'working', undefined]);
  expect(rows.map(row => row.querySelector('[data-nc-status]')?.textContent)).toEqual(['running', 'running', 'done']);
  for (const row of rows) expect(within(row as HTMLElement).queryByText(/^(Running|Finished)$/)).toBeNull();
  for (const row of rows) expect(row.getBoundingClientRect().height).toBe(27);
});


it('preserves a long unknown phase without overflowing the name or hiding its exact description', async () => {
  await page.viewport(1000, 900);
  const phase = 'future-provider-execution-phase-with-an-unusually-long-name';
  renderPage({ tasks: [task('Inspect a long task name in a narrow panel', phase, null)] });
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const row = document.querySelector('[data-nc-work-inventory] [data-nc-row]')!;
  const button = row.querySelector('button')!;
  expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
  expect(button.getAttribute('aria-description')).toBe(phase);
  expect(row.getAttribute('title')).toContain(phase);
  expect(button.children[1].firstElementChild!.getBoundingClientRect().width).toBeGreaterThan(60);
  expect(row.getBoundingClientRect().height).toBe(27);
});


it('right-aligns task states and centers conversation indicators on the Mark all read axis', async () => {
  await page.viewport(1400, 900);
  renderPage({ onStartConversation: vi.fn(), onMarkAllConversationsRead: vi.fn(), onDeleteCard: vi.fn(),
    terminals: [terminalFixture({ id: 'worker', title: 'Runtime' })],
    tasks: [task('Has menu', 'running', 'worker'), task('No menu', 'done', null)],
    conversationContextList: <ChatList context showTrack={false} onOpen={vi.fn()}
      cards={{ running: 'working' }} unreadIds={new Set(['unread'])} awaitingInputIds={new Set(['question'])}
      conversations={['running', 'unread', 'question', 'quiet'].map(id => ({ id, provider: 'codex', trackId: 'w1', title: id,
        isLead: false, kind: 'agent', state: 'running', updatedAt: 1 }))} />,
  });
  const root = document.querySelector<HTMLElement>('[data-nc-desktop-panel]')!;
  const mark = page.getByRole('button', { name: 'Mark all read', exact: true }).element().getBoundingClientRect();
  const axis = (mark.left + mark.right) / 2;
  for (const [name, state] of [['running', 'working'], ['unread', 'unread'], ['question', 'attention']] as const) {
    const row = page.getByRole('button', { name: `Conversation ${name}${state === 'working' ? ', working' : ''}`, exact: true }).element();
    const marker = [...row.querySelectorAll<HTMLElement>('[data-nc-activity]')].find(node => node.getAttribute('data-nc-activity') === state)!;
    expect(marker).not.toBeNull();
    expect((marker.getBoundingClientRect().left + marker.getBoundingClientRect().right) / 2).toBeCloseTo(axis, 2);
    expect(marker.checkVisibility({ checkOpacity: true })).toBe(true);
    if (state === 'working') expect(getComputedStyle(marker).animationName).not.toBe('none');
  }
  const quiet = page.getByRole('button', { name: 'Conversation quiet', exact: true }).element();
  expect(quiet.querySelector('[data-nc-activity]')).toBeNull();
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  await userEvent.hover(document.body);
  const statuses = ['Has menu', 'No menu'].map(id => {
    const row = [...root.querySelectorAll('[data-nc-row]')].find(node => node.getAttribute('data-nc-row') === `task:${id}`)!;
    return row.querySelector('button')!.lastElementChild!.getBoundingClientRect().right;
  });
  expect(statuses[0]).toBeCloseTo(statuses[1], 2);
});


it.each([false, true])('shares Progress and Workbench press and disclosure motion with reduced motion=%s', async (reduced) => {
  await page.viewport(1400, 900);
  await commands.emulateReducedMotion(reduced);
  try {
    render(<DepthFeedback />);
    renderPage({ tasks: [task('Check unified motion', 'running', null)] });
    for (const title of ['Progress', 'Terminals']) {
      const toggle = page.getByRole('button', { name: title, exact: true }).element() as HTMLButtonElement;
      const body = document.getElementById(toggle.getAttribute('aria-controls')!)!;
      const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
      const arrow = toggle.querySelector<HTMLElement>('[data-nc-spring-rotation]')!;
      expect(arrow).not.toBeNull();
      fireEvent.pointerDown(toggle, { pointerId: 1, isPrimary: true, button: 0 });
      expect(toggle.getAnimations()).toHaveLength(reduced ? 0 : 1);
      if (!reduced) {
        const press = toggle.getAnimations()[0];
        press.pause(); press.currentTime = 80;
        expect(new DOMMatrix(getComputedStyle(toggle).transform).a).toBeLessThan(1);
      }
      fireEvent.pointerUp(toggle, { pointerId: 1 });
      // The shared native button owns the entire header hit area.
      await userEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe(String(!wasOpen));
      expect(body.hidden).toBe(wasOpen);
      await expect.poll(() => arrow.getAnimations().length).toBe(0);
      expect(getComputedStyle(arrow).rotate).toBe(wasOpen ? '0deg' : '90deg');
      toggle.focus();
      await userEvent.keyboard('{Enter}');
      expect(toggle.getAttribute('aria-expanded')).toBe(String(wasOpen));
      await userEvent.keyboard(' ');
      expect(toggle.getAttribute('aria-expanded')).toBe(String(!wasOpen));
      expect(document.activeElement).toBe(toggle);
      await expect.poll(() => toggle.getAnimations().length).toBe(0);
    }
  } finally { await commands.emulateReducedMotion(false); }
});

it('omits Mark all read when no callback is supplied', async () => {
  await page.viewport(1400, 900);
  renderPage({ onStartConversation: vi.fn() });
  expect(page.getByRole('button', { name: 'Mark all read', exact: true }).query()).toBeNull();
});

it('shows Mark all read without hover, muted and aligned beside New conversation', async () => {
  await page.viewport(1400, 900);
  const markRead = vi.fn();
  renderPage({ onStartConversation: vi.fn(), onMarkAllConversationsRead: markRead });
  await userEvent.hover(document.body);
  const button = page.getByRole('button', { name: 'Mark all read', exact: true });
  await expect.element(button).toBeVisible();
  const control = button.element() as HTMLButtonElement;
  expect(control.parentElement!.checkVisibility({ checkOpacity: true })).toBe(true);
  const svg = control.querySelector('svg')!;
  const probe = document.createElement('span');
  probe.style.color = 'var(--text-3)'; control.append(probe);
  await expect.poll(() => getComputedStyle(svg).color).toBe(getComputedStyle(probe).color);
  const plus = page.getByRole('button', { name: 'New conversation', exact: true }).element();
  const rect = control.getBoundingClientRect(); const plusRect = plus.getBoundingClientRect();
  expect(rect.width).toBe(18); expect(rect.height).toBe(18);
  expect(rect.top).toBeCloseTo(plusRect.top, 2);
  expect(rect.right).toBeLessThan(plusRect.left);
  expect(control.parentElement!.parentElement).toBe(plus.parentElement!.parentElement);
  await userEvent.hover(control);
  probe.style.color = 'var(--text)';
  await expect.poll(() => getComputedStyle(svg).color).toBe(getComputedStyle(probe).color);
  await expect.element(page.getByRole('tooltip', { name: 'Mark all read', exact: true })).toBeVisible();
  await userEvent.hover(document.body);
  plus.focus();
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(document.activeElement).toBe(control);
  expect(control.matches(':focus-visible')).toBe(true);
  await expect.poll(() => getComputedStyle(svg).color).toBe(getComputedStyle(probe).color);
  await button.click(); expect(markRead).toHaveBeenCalledOnce();
  probe.remove();
});

it.each([false, true])('shows the mobile Conversations read action only with a callback (%s)', async available => {
  await page.viewport(390, 844);
  const markRead = vi.fn();
  renderPage({ panel: 'conversations', onMarkAllConversationsRead: available ? markRead : undefined });
  const header = document.querySelector('[data-nc-mobile-panel] [data-nc-mobile-header]')!;
  expect(header.textContent).toContain('Conversations');
  const button = header.querySelector<HTMLButtonElement>('button[aria-label="Mark all read"]');
  if (available) {
    expect(button!.checkVisibility({ checkOpacity: true })).toBe(true);
    expect(getComputedStyle(button!)).toMatchObject({
      borderTopWidth: '0px', backgroundColor: 'rgba(0, 0, 0, 0)', boxShadow: 'none',
    });
    await userEvent.click(button!);
    expect(markRead).toHaveBeenCalledOnce();
  } else expect(button).toBeNull();
});

it('keeps the first six direct children on the shared grid and reveals the rest on demand', async () => {
  await page.viewport(1400, 900);
  const title = 'A long release planning title '.repeat(7).trim();
  const open = vi.fn();
  renderPage({
    onStartConversation: vi.fn(),
    onMarkAllConversationsRead: vi.fn(),
    conversationContextList: <ChatList context onOpen={open} cards={{ 'child-0': 'failed', 'child-1': 'input' }}
      conversations={[
        { id: 'primary', provider: 'codex', trackId: 'w1', title: 'Lead', trackTitle: title, isLead: true, kind: 'agent', state: 'idle', updatedAt: 10 },
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `child-${i}`, provider: 'codex' as const, trackId: 'w1', parentSessionId: 'primary',
          title: `Child ${i}`, kind: 'agent' as const, state: 'idle' as const, updatedAt: i,
        })),
      ]} />,
  });

  const primary = page.getByRole('button', { name: `Conversation ${title}`, exact: true }).element();
  expect(primary.querySelector('svg')?.classList.contains('lucide-compass')).toBe(true);
  expect(primary.getAttribute('title')).toBe(`Primary: ${title}`);
  const name = page.getByText(title, { exact: true }).element();
  expect(getComputedStyle(name).textOverflow).toBe('ellipsis');
  expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  const parentBadge = within(primary as HTMLElement).getByText('Primary', { exact: true, selector: 'span:not([hidden])' });
  expect(parentBadge.getBoundingClientRect().width).toBeGreaterThan(0);
  expect(primary.getBoundingClientRect().height).toBe(27);

  const toggle = page.getByRole('button', { name: `Child conversations for ${title}`, exact: true });
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  const branch = document.getElementById(toggle.element().getAttribute('aria-controls')!)!;
  const children = () => [...branch.querySelectorAll('button[aria-label^="Conversation Child"]')];
  expect(children().map(row => row.getAttribute('aria-label'))).toEqual(
    [0, 1, 7, 6, 5, 4].map(i => `Conversation Child ${i}`),
  );
  expect(children().every(row => row.getBoundingClientRect().height === 24)).toBe(true);
  expect([...children()[0].querySelectorAll('svg')].some(svg => svg.classList.contains('lucide-message-square'))).toBe(false);
  const rail = children()[0].firstElementChild!.getBoundingClientRect();
  const center = (box: DOMRect) => (box.left + box.right) / 2;
  expect(center(rail)).toBeCloseTo(center(primary.querySelector('svg')!.getBoundingClientRect()), 2);
  const create = page.getByRole('button', { name: 'New conversation', exact: true }).element();
  expect(center(toggle.element().getBoundingClientRect())).toBeCloseTo(center(create.getBoundingClientRect()), 2);

  await page.getByRole('button', { name: 'Show 2 more', exact: true }).click();
  expect(children()).toHaveLength(8);
  await page.getByRole('button', { name: 'Conversation Child 2', exact: true }).click();
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'child-2' }));
});

it('keeps running children reachable and reopens a manually collapsed branch only for new activity', async () => {
  await page.viewport(1400, 900);
  const primary = { id: 'primary', provider: 'codex', trackId: 'w1', title: 'Primary', isLead: true,
    kind: 'agent', state: 'idle', updatedAt: 10 } as const;
  const conversations = [primary, ...Array.from({ length: 8 }, (_, index) => ({
    ...primary, id: `child-${index}`, title: `Child ${index}`, isLead: false,
    parentSessionId: primary.id, updatedAt: index,
  }))];
  const initial = Object.fromEntries(conversations.slice(1, -1).map(row => [row.id, 'working' as const]));
  const draw = (cards: typeof initial) => <ChatList context onOpen={vi.fn()} conversations={conversations} cards={cards} />;
  const view = render(draw(initial));
  const toggle = page.getByRole('button', { name: 'Child conversations for Primary', exact: true });
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  const childRows = () => document.getElementById(toggle.element().getAttribute('aria-controls')!)
    ?.querySelectorAll('[data-nc-companion-activity="working"]');
  expect(childRows()).toHaveLength(7);
  await toggle.click();
  await expect.element(toggle).toHaveAttribute('title', 'Active in child: Child 6');
  await expect.element(page.getByRole('button', { name: 'Conversation Primary', exact: true })).toHaveTextContent('Child active');
  view.rerender(draw({ ...initial }));
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
  view.rerender(draw({ ...initial, 'child-7': 'working' }));
  await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(childRows()).toHaveLength(8);
});
