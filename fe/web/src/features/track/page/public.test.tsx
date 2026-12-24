// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import { NEUTRAL_ACTIVITY } from '../../../../../core/domain/track.ts';
import { deriveTrackPageView } from '../../../../../core/view/track-page.ts';
import { Dialog } from '../../../ui/dialog/public.tsx';
import { TrackPage, type TrackPageProps } from './public.tsx';
import { openInventoryDisclosures, terminalFixture, renderPage, track } from './test-fixtures.tsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('leaves Escape to a dialog above an open panel', async () => {
  const closePanel = vi.fn();
  const closeDialog = vi.fn();
  renderPage({ panel: 'cards', onClosePanel: closePanel });
  render(<Dialog purpose="info" origin={{ kind: 'surface-center' }} open title="Confirm action" onClose={closeDialog}><p>Review this action.</p></Dialog>);
  await userEvent.keyboard('{Escape}');
  expect(closeDialog).toHaveBeenCalledOnce();
  expect(closePanel).not.toHaveBeenCalled();
});

async function openCards(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Terminals' }));
  openInventoryDisclosures(document.body);
}

async function openDesktopTrackActions(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /^Track actions for / }));
  await screen.findByRole('menu', { name: /^Track actions for / });
}

describe('TrackPage header', () => {
  it('shows the track title and no badge while the track is open', () => {
    renderPage({ track: track({ title: 'Ship the rewrite' }) });
    expect(screen.getByRole('button', { name: 'Rename track' }).textContent).toBe('Ship the rewrite');
    expect(screen.queryAllByRole('status', { name: 'Track closed' })).toHaveLength(0);
  });

  it('keeps the masthead and running head still while a Track is working', () => {
    const view = renderPage({
      track: track({ title: 'Ship the rewrite', closedAt: 5, working: true, updatedAt: Date.UTC(2026, 10, 29, 12) }),
      areaName: 'Perga Core',
    });
    expect(screen.getByRole('button', { name: 'Rename track' }).textContent).toBe('Ship the rewrite');
    expect(screen.getByText('Perga Core')).toBeTruthy();
    expect(screen.getByText(/^Updated 2026-11-/)).toBeTruthy();
    expect(view.container.querySelector('[data-nc-activity="working"]')).toBeNull();
  });

  it('shows the Closed badge on a closed track', () => {
    renderPage({ track: track({ closedAt: 5 }) });
    expect(screen.getAllByRole('status', { name: 'Track closed' })).toHaveLength(2);
  });

  it('reopens a closed track from the desktop Track actions menu', async () => {
    const onReopenTrack = vi.fn();
    renderPage({ track: track({ closedAt: 5 }), canReopenTrack: true, onReopenTrack });
    await openDesktopTrackActions();
    await userEvent.click(await screen.findByRole('menuitem', { name: /Reopen/ }));
    expect(onReopenTrack).toHaveBeenCalledOnce();
  });

  it('deduplicates Reopen while the first request is pending', async () => {
    let finishReopen!: () => void;
    const pendingReopen = new Promise<void>((resolve) => { finishReopen = resolve; });
    const onReopenTrack = vi.fn(() => pendingReopen);
    renderPage({ track: track({ closedAt: 5 }), canReopenTrack: true, onReopenTrack });

    const trigger = screen.getByRole('button', { name: /^Track actions for / });
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('menuitem', { name: /Reopen/ }));
    expect(onReopenTrack).toHaveBeenCalledOnce();

    await openDesktopTrackActions();
    const repeatedAction = await screen.findByRole('menuitem', { name: /Reopen/ });
    expect(repeatedAction.getAttribute('aria-disabled')).toBe('true');
    repeatedAction.click();
    expect(onReopenTrack).toHaveBeenCalledOnce();

    await act(async () => {
      finishReopen();
      await pendingReopen;
    });
    expect(repeatedAction.getAttribute('aria-disabled')).toBe('true');
  });

  it('closes an open track from the desktop Track actions menu, and offers no Reopen', async () => {
    const onCloseTrack = vi.fn();
    renderPage({ canCloseTrack: true, onCloseTrack });
    await openDesktopTrackActions();
    expect(screen.queryByRole('menuitem', { name: /Reopen/ })).toBeNull();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close' }));
    expect(onCloseTrack).toHaveBeenCalledOnce();
  });

  it('offers no Close where the server withholds it', async () => {
    renderPage({ canCloseTrack: false });
    await openDesktopTrackActions();
    expect(screen.queryByRole('menuitem', { name: 'Close' })).toBeNull();
    expect(await screen.findByRole('menuitem', { name: 'Delete track' })).toBeTruthy();
  });

  it('deduplicates Close while the first request is pending', async () => {
    let finishClose!: () => void;
    const pendingClose = new Promise<void>((resolve) => { finishClose = resolve; });
    const onCloseTrack = vi.fn(() => pendingClose);
    renderPage({ canCloseTrack: true, onCloseTrack });

    await userEvent.click(screen.getByRole('button', { name: /^Track actions for / }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close' }));
    await openDesktopTrackActions();
    const repeatedAction = await screen.findByRole('menuitem', { name: 'Close' });
    expect(repeatedAction.getAttribute('aria-disabled')).toBe('true');
    repeatedAction.click();
    expect(onCloseTrack).toHaveBeenCalledOnce();

    await act(async () => {
      finishClose();
      await pendingClose;
    });
    expect(repeatedAction.getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps Close reachable from compact Track actions', async () => {
    const onCloseTrack = vi.fn();
    renderPage({ canCloseTrack: true, onCloseTrack });
    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Close' }));
    expect(onCloseTrack).toHaveBeenCalledOnce();
  });

  it('keeps Reopen reachable from compact Track actions', async () => {
    const onReopenTrack = vi.fn();
    renderPage({ track: track({ closedAt: 5 }), canReopenTrack: true, onReopenTrack });
    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reopen' }));
    expect(onReopenTrack).toHaveBeenCalledOnce();
  });

  it('falls back to the untitled label for a blank title', () => {
    renderPage({ track: track({ title: '  ' }) });
    expect(screen.getByRole('button', { name: 'Rename track' }).textContent).toBe('Untitled track');
  });

  it('carries no ancestor navigation of its own', () => {
    renderPage({ track: track({ title: 'Ship the rewrite' }) });
    expect(screen.queryByRole('button', { name: 'Back to area' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Today' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Back to track' })).toBeNull();
  });

  it.each([undefined, 'docs/README.md'])('labels desktop and mobile file Back with %s', async backLabel => {
    const onClose = vi.fn();
    renderPage({ fileViewer: { label: 'README.md', fullPath: '/repo/README.md', backLabel,
      render: () => <div>Document</div>, onClose } });
    const desktopLabel = backLabel === undefined ? 'Back to track' : `Back to ${backLabel}`;
    const desktop = screen.getByTitle(desktopLabel);
    expect(desktop.getAttribute('aria-label')).toBe(desktopLabel);
    await userEvent.click(desktop);
    const buttons = screen.getAllByRole('button', { name: backLabel === undefined ? 'Back to Report' : desktopLabel });
    const mobile = buttons.find(button => button !== desktop)!;
    await userEvent.click(mobile);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

});

describe('TrackPage task inventory', () => {
  /* A declaration nobody has dispatched: no status. A withdrawn or unreadable declaration also has no worker kind. */
  const task = (
    key: string,
    state: 'ready' | 'not-ready' | 'withdrawn' | 'unreadable',
    blockId = `b-${key}`,
  ): ReportTaskRow => ({
    blockId, key, state, workerCardId: null, status: null, statusDetail: null,
    kind: state === 'withdrawn' || state === 'unreadable' ? null : 'codex',
    declaration: state === 'ready' ? null
      : state === 'withdrawn' ? 'Withdrawn' : state === 'unreadable' ? 'Unreadable' : 'Not ready',
    pendingReason: null,
  });

  /** A task the kernel has a `tasks` row for: a status, maybe a card, and optionally the kernel's reason. */
  const running = (
    key: string,
    status: string,
    workerCardId: string | null,
    kind: 'codex' | 'claude' | 'terminal' = 'codex',
    statusDetail: string | null = null,
  ): ReportTaskRow => ({
    blockId: `b-${key}`, key, state: 'ready', workerCardId, status, statusDetail, kind, declaration: null,
    pendingReason: null,
  });

  /* A row's indicator is the kernel's per-card verdict; a task is keyed by its worker card, so a task with none has no indicator. */
  it('keeps kernel card verdicts in the row metadata and indicates running tasks', () => {
    const cards = [
      terminalFixture({ id: 'asking', title: 'Asking worker',
        status: 'running' }),
      terminalFixture({ id: 'independent', title: 'Independent stale resource',
        status: 'running' }),
    ];
    const tasks = [
      running('impl', 'running', 'busy'),
      running('gate', 'running', null),
      { ...running('doc', 'dispatched', 'stale'), execution: {
        sessionId: 'a1', runCount: 1, createdAtMs: 1000, finishedAtMs: null, status: 'running', label: 'Running', statusDetail: null,
        workerCardId: 'stale', blockingReason: null,
      } },
    ];
    const { container } = renderPage({
      terminals: cards, tasks,
      track: track({ cards: { busy: 'working', asking: 'input' } }),
    }); openInventoryDisclosures(document.body);
    const desktop = container.querySelector('[data-nc-desktop-panel]')!;
    const rows = [...desktop.querySelectorAll('[data-nc-row]')];
    const indicators = Object.fromEntries(rows.map((row): [string, string | null] => [
      row.getAttribute('data-nc-row') ?? '', row.querySelector('[data-nc-inventory-metadata] [data-nc-activity]')?.getAttribute('data-nc-activity') ?? null,
    ]));
    const statuses = Object.fromEntries(rows.map((row): [string, string | null] => [
      row.getAttribute('data-nc-row') ?? '', row.querySelector('[data-nc-status]')?.getAttribute('data-nc-status') ?? null,
    ]));
    expect(indicators).toEqual({
      'tool:asking': 'attention',
      /* An independent running resource cannot inherit a verdict from its session. */
      'tool:independent': null,
      /* Tasks: by worker card — none for a task without one, none for a
         running execution whose card the kernel did not list. */
      'task:b-impl': 'working', 'task:b-doc': null, 'task:b-gate': null,
    });
    expect(Object.fromEntries(rows.map(row => [row.getAttribute('data-nc-row'),
      row.querySelector('button > :last-child [data-nc-activity]')?.getAttribute('data-nc-activity') ?? null])))
      .toEqual({ 'tool:asking': 'attention', 'tool:independent': null,
        'task:b-impl': 'working', 'task:b-doc': 'working', 'task:b-gate': 'working' });
    expect(statuses).toEqual({
      'tool:asking': 'running', 'tool:independent': 'running',
      'task:b-impl': 'running', 'task:b-doc': 'running', 'task:b-gate': 'running',
    });
  });

  it('terminal and task rows speak the kernel verdict', () => {
    const cards = [
      terminalFixture({ id: 'quiet', title: 'Quiet card' }),
    ];
    const tasks = [running('impl', 'running', 'busy'), running('doc', 'failed', 'broken'), task('plain', 'ready')];
    const { container } = renderPage({
      terminals: cards, tasks,
      track: track({ cards: { busy: 'working', broken: 'failed' } }),
    }); openInventoryDisclosures(document.body);
    const desktop = container.querySelector('[data-nc-desktop-panel]')!;
    const row = (id: string) => {
      const found = [...desktop.querySelectorAll('[data-nc-row]')].find((node) => node.getAttribute('data-nc-row') === id);
      if (found === undefined) throw new Error(`no row ${id}`);
      return found as HTMLElement;
    };
    expect(within(row('task:b-impl')).getByText('Flow running')).toBeTruthy();
    expect(within(row('task:b-doc').querySelector<HTMLElement>('[data-nc-inventory-metadata]')!).getByText('Execution failed')).toBeTruthy();
    expect(row('task:b-impl').querySelector('[data-nc-inventory-metadata] [data-nc-activity="working"]')).not.toBeNull();
    expect(row('task:b-impl').querySelector('svg[data-nc-activity="working"][data-nc-working-kind="flow"]')).not.toBeNull();
    expect(within(row('task:b-impl')).getByText('Flow running').getAttribute('data-nc-activity')).toBeNull();
    for (const id of ['tool:quiet', 'task:b-plain']) {
      expect(within(row(id)).queryByText(/^(Working|Needs input|Needs attention|Unread updates)$/)).toBeNull();
    }
  });

  it('has no Folder module: nobody chooses a track cwd any more', () => {
    renderPage({ tasks: [] });
    expect(screen.queryByText('Folder')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Terminals' })).getByRole('heading', { name: 'Terminals' })).toBeTruthy();
  });

  it('says no tasks are declared yet when the report has none', () => {
    renderPage({ tasks: [] });
    expect(screen.getByText('No tasks yet')).toBeTruthy();
  });

  it('names only the states that are not the ordinary one', () => {
    renderPage({ tasks: [task('alpha', 'ready'), task('beta', 'not-ready'), task('gone', 'withdrawn')] });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    expect(screen.getByRole('button', { name: 'alpha' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /beta.*Not ready/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /gone.*Withdrawn/ })).toBeTruthy();
    expect(screen.queryByText('Ready')).toBeNull();
  });

  it('names an unreadable task by its block id and says so', () => {
    renderPage({ tasks: [task('b_bf88', 'unreadable', 'b_bf88')] });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    const row = screen.getByRole('button', { name: /b_bf88.*Unreadable/ });
    expect(row).toBeTruthy();
    expect(screen.queryByText('Not ready')).toBeNull();
  });

  it('opens a task by its block id, not by its key', async () => {
    const onOpenTask = vi.fn();
    renderPage({ tasks: [task('alpha', 'ready', 'b-17')], onOpenTask });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    await userEvent.click(screen.getByRole('button', { name: 'alpha' }));
    expect(onOpenTask).toHaveBeenCalledWith('b-17');
  });

  /* The visible word is `aria-hidden`; the same complete phrase stays on the reveal control's accessible description. */
  it('keeps the full status on the reveal control without a duplicate status graphic', () => {
    const { container } = renderPage({
      existingSessionIds: new Set(['card-9', 'card-4']),
      tasks: [
        running('alpha', 'running', 'card-9', 'terminal'),
        running('beta', 'pending', null),
        running('delta', 'failed', 'card-4'),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    expect(screen.getByRole('button', { name: 'alpha' }).getAttribute('aria-description')).toBe('running');
    expect(screen.getByRole('button', { name: 'beta' }).getAttribute('aria-description')).toBe('pending');
    expect(screen.getByRole('button', { name: 'delta' }).getAttribute('aria-description')).toBe('failed');
    expect(container.querySelectorAll('[data-nc-task-status-text]')).toHaveLength(3);
    expect(screen.queryAllByRole('img', { name: /^Status: / })).toEqual([]);
  });

  it('shows the running arc and keeps detailed status metadata', () => {
    const queued: ReportTaskRow = {
      ...running('beta', 'pending', null),
      pendingReason: {
        message: 'Track busy',
      },
    };
    const { container } = renderPage({
      tasks: [running('alpha', 'running', 'card-9', 'terminal'), queued],
      existingSessionIds: new Set(['card-9']),
    }); openInventoryDisclosures(document.body);
    const inventory = container.querySelector<HTMLElement>('[data-nc-module="work"]');
    expect(inventory).not.toBeNull();
    expect([...inventory!.querySelectorAll('[data-nc-task-status-text]')].map((node) => node.textContent))
      .toEqual(['running', 'pending']);
    expect(inventory!.querySelector('[data-nc-task-status-text=""][title="pending — Track busy"]')).not.toBeNull();
    expect(inventory!.querySelectorAll('[data-nc-row]')).toHaveLength(2);
    expect(inventory!.querySelector('[data-nc-row="task:b-alpha"] svg[data-nc-activity="working"][data-nc-working-kind="flow"]')).not.toBeNull();
    expect(within(inventory!).queryByText('Running', { exact: true })).toBeNull();
    expect(screen.queryAllByRole('img', { name: /^Status: / })).toEqual([]);
  });

  it('includes canceled tasks in the compact status totals', () => {
    renderPage({ tasks: [running('stopped', 'canceled', null)] });
    expect(screen.getByRole('button', { name: 'Progress' }).getAttribute('aria-expanded')).toBe('false');
    openInventoryDisclosures(document.body);
    expect(document.querySelector('[data-nc-row="task:b-stopped"] [data-nc-status]')?.textContent).toBe('canceled');
  });

  /* The compact carrier prints the bare word and keeps the full kernel reason
     in its tooltip and the row control's accessible description. */
  it('shows only the failed word and keeps its reason on hover and the reveal description', () => {
    const { container } = renderPage({
      existingSessionIds: new Set(['card-9', 'card-4']),
      tasks: [
        running('alpha', 'running', 'card-9', 'terminal'),
        running('delta', 'failed', 'card-4', 'codex', 'track 9a4c is not a git repository'),
      ],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    const status = container.querySelector('[data-nc-row="task:b-delta"] [data-nc-task-status-text]');
    expect(status?.textContent).toBe('failed');
    expect(status?.getAttribute('title')).toBe('failed — track 9a4c is not a git repository');
    expect(status?.getAttribute('data-nc-status')).toBe('failed');
    expect(screen.getByRole('button', { name: 'delta' }).getAttribute('aria-description'))
      .toBe('failed — track 9a4c is not a git repository');
  });

  it('offers a sessionless watch in mobile Tasks even without a task declaration block', () => {
    const source = { id: 'task:ci', state: 'working', kind: 'task_waiting', label: 'CI', reason: 'Watching',
      target: { kind: 'task', taskId: 'ci', blockId: 'flow:ci' } } as const;
    const onRevealActivitySource = vi.fn();
    const { container } = renderPage({ panel: 'tasks', track: track({ activitySources: [source], flowWaiting: true }),
      onRevealActivitySource });
    const mobile = container.querySelector<HTMLElement>('[data-nc-mobile-panel]')!;
    expect(mobile.querySelector('[data-nc-working-kind="watch"]')).toBeTruthy();
    within(mobile).getByRole('button', { name: 'CI' }).click();
    expect(onRevealActivitySource).toHaveBeenCalledWith(source);
  });

  it('gives the mobile Task row the same reason, as its control’s description', () => {
    const { container } = renderPage({
      tasks: [running('delta', 'failed', 'card-4', 'codex', 'track 9a4c is not a git repository')],
      panel: 'tasks',
    });
    const row = container.querySelector('[data-nc-mobile-panel] [data-nc-row="b-delta"]');
    expect(row, 'the mobile task row must be on the page').not.toBeNull();
    const control = within(row as HTMLElement).getByRole('button', { name: 'delta' });
    const described = control.getAttribute('aria-describedby');
    expect(described, 'the mobile reveal control must carry a description').not.toBeNull();
    expect(document.getElementById(described!)?.textContent)
      .toBe('failed — track 9a4c is not a git repository');
  });

  it('draws no status carrier for a declaration the kernel has not dispatched', () => {
    renderPage({ tasks: [task('alpha', 'ready'), task('beta', 'not-ready'), task('gone', 'withdrawn')] });
    /* By name, not by role alone: the header's closed badge is a named status too. */
    expect(screen.queryAllByRole('img', { name: /^Status: / })).toEqual([]);
  });

  it('reveals the block from the row even when the task has a worker card', async () => {
    const onOpenCard = vi.fn();
    const onOpenTask = vi.fn();
    renderPage({ tasks: [running('alpha', 'running', 'card-9', 'terminal')], existingSessionIds: new Set(['card-9']), onOpenCard, onOpenTask });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    await userEvent.click(screen.getByRole('button', { name: 'alpha' }));
    expect(onOpenTask).toHaveBeenCalledWith('b-alpha');
    expect(onOpenCard).not.toHaveBeenCalled();
  });

  it('renders the kind as plain text, not a control, when there is no card to open', async () => {
    const onOpenCard = vi.fn();
    const onOpenTask = vi.fn();
    renderPage({ tasks: [running('beta', 'running', null, 'codex')], onOpenCard, onOpenTask });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    expect(screen.queryByRole('button', { name: 'codex' })).toBeNull();
    const kind = screen.getByText('codex');
    expect(kind.tagName).toBe('SPAN');
    await userEvent.click(kind);
    expect(onOpenCard).not.toHaveBeenCalled();
  });

  it('offers no kind and no card control on a withdrawn row', () => {
    renderPage({ tasks: [task('gone', 'withdrawn')] });
    fireEvent.click(screen.getByRole('button', { name: 'Progress' }));
    expect(screen.queryByText('codex')).toBeNull();
    expect(screen.queryByText('terminal')).toBeNull();
    expect(screen.getAllByRole('button', { name: /gone/ }).length).toBe(1);
  });

  it('strikes through a withdrawn declaration but not an ordinary one', () => {
    renderPage({ tasks: [task('gone', 'withdrawn')] }); openInventoryDisclosures(document.body);
    expect(screen.getByText('gone').className).toContain('taskWithdrawn');
    cleanup();
    renderPage({ tasks: [task('beta', 'not-ready')] }); openInventoryDisclosures(document.body);
    expect(screen.getByText('beta').className).not.toContain('taskWithdrawn');
  });
});

describe('TrackPage card inventory', () => {
  it('separates Cards, Tasks, and Delete in the Track actions menu', async () => {
    const onOpenTask = vi.fn();
    renderPage({
      tasks: [{
        blockId: 'task-1', key: 'mobile-layout', state: 'ready', declaration: null,
        status: null, statusDetail: null, kind: 'codex', workerCardId: null, pendingReason: null,
      }],
      onOpenTask,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Terminals' })).toBeTruthy();
    expect(await screen.findByRole('menuitem', { name: 'Tasks' })).toBeTruthy();
    expect(await screen.findByRole('menuitem', { name: 'Conversations' })).toBeTruthy();
    expect(await screen.findByRole('menuitem', { name: 'Delete track' })).toBeTruthy();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Tasks' }));
    openInventoryDisclosures(document.body);
    expect(screen.getByRole('heading', { name: 'Tasks' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Terminals' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'mobile-layout' }));
    expect(onOpenTask).toHaveBeenCalledWith('task-1');
  });

  it('reveals the block when a mobile Task row is tapped', async () => {
    const onOpenTask = vi.fn();
    const { container } = renderPage({
      tasks: [{
        blockId: 'task-1', key: 'mobile-layout', state: 'ready', declaration: null,
        status: null, statusDetail: null, kind: 'codex', workerCardId: null, pendingReason: null,
      }],
      panel: 'tasks',
      onOpenTask,
    });
    openInventoryDisclosures(container);
    const row = container.querySelector('[data-nc-mobile-panel] [data-nc-row="task-1"]');
    expect(row, 'the mobile task row must be on the page').not.toBeNull();
    await userEvent.click(within(row as HTMLElement).getByRole('button'));
    expect(onOpenTask).toHaveBeenCalledWith('task-1');
    expect(onOpenTask).toHaveBeenCalledTimes(1);
  });

  const MENU_CARDS = [terminalFixture({ id: 'card-1', title: 'Build log' })];
  const MENU_TASKS: readonly ReportTaskRow[] = [{
    blockId: 'block-1', key: 'alpha-impl', state: 'ready', declaration: null,
    status: null, statusDetail: null, kind: 'codex', workerCardId: null, pendingReason: null,
  }];

  it('offers exactly the derived row modules, in the derivation’s order', async () => {
    renderPage({
      terminals: MENU_CARDS,
      tasks: MENU_TASKS,
      outlineItems: [{ blockId: 'section-1', label: 'What changed', excerpt: '', number: 1, children: [] }],
    });
    const modules = deriveTrackPageView({ existingSessionIds: new Set(['card-9']), terminals: MENU_CARDS, tasks: MENU_TASKS, activity: NEUTRAL_ACTIVITY }).rowModules;
    expect(modules.length).toBeGreaterThan(1);

    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
      'Outline',
      ...modules.map((module) => module.title),
      'Conversations',
      'Delete track',
    ]);
  });

  it('and each of those entries opens the module it names', async () => {
    const modules = deriveTrackPageView({ existingSessionIds: new Set(['card-9']), terminals: MENU_CARDS, tasks: MENU_TASKS, activity: NEUTRAL_ACTIVITY }).rowModules;
    for (const [index, module] of modules.entries()) {
      /* No `outlineItems`, so the derived entries start the list and their menu
         position is their index in `rowModules`. */
      const { container } = renderPage({ terminals: MENU_CARDS, tasks: MENU_TASKS });
      await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
      await userEvent.click((await screen.findAllByRole('menuitem'))[index]);
      const painted = container.querySelector('[data-nc-mobile-panel] [data-nc-module]');
      expect(painted?.getAttribute('data-nc-module'), `menu entry ${index}`).toBe(module.key);
      cleanup();
    }
  });

  /* A panel value the renderer does not special-case must reach the row-module lookup, not a trailing Conversations arm; the cast hands in an out-of-union value that `asMobilePanel` would fold to `null` in production. */
  it('routes an unrecognised panel value into the row-module lookup, not Conversations', () => {
    const unknown = 'no-such-module' as NonNullable<TrackPageProps['panel']>;
    expect(() => renderPage({ terminals: MENU_CARDS, tasks: MENU_TASKS, panel: unknown }))
      .toThrow('the track page view has no no-such-module module');
  });

  it('moves the mobile Outline into its own list and returns to the selected report anchor', async () => {
    const onOpenOutline = vi.fn();
    renderPage({
      outlineItems: [{
        blockId: 'section-1', label: 'What changed', excerpt: '', number: 1,
        children: [{ blockId: 'benchmark', label: 'Read path benchmark' }],
      }],
      onOpenOutline,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Outline' }));
    expect(screen.getByRole('heading', { name: 'Outline' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Read path benchmark' }));
    expect(onOpenOutline).toHaveBeenCalledWith('benchmark');
  });

  it('keeps quick Chat floating on Report and leaves Conversations as history only', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    const onQuickChat = vi.fn();
    renderPage({
      conversationList: <button type="button">Previous conversation</button>,
      onStartConversation: onQuickChat,
    });
    const reportChat = document.querySelector<HTMLButtonElement>('[data-nc-mobile-report-chat]');
    expect(reportChat).toBeTruthy();
    expect(reportChat?.textContent).toBe('Chat');
    await userEvent.click(reportChat!);
    expect(onQuickChat).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Track actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Conversations' }));
    expect(screen.getByRole('heading', { name: 'Conversations' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Previous conversation' })).toBeTruthy();
    expect(document.querySelector('[data-nc-mobile-report-chat]')).toBeNull();
  });

  it('treats the compact inventory as a pushed page with an explicit return to Report', async () => {
    const { container } = renderPage({ terminals: [terminalFixture({ id: 'k1', title: 'Build log' })] });
    const panel = container.querySelector('[data-nc-mobile-page]');
    expect(panel?.getAttribute('data-nc-mobile-page')).toBe('closed');

    await openCards();
    expect(panel?.getAttribute('data-nc-mobile-page')).toBe('open');
    expect(screen.getByRole('heading', { name: 'Terminals' })).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Back to Report' }));
    expect(panel?.getAttribute('data-nc-mobile-page')).toBe('closed');
  });

  it('keeps a source-obscured mobile panel inaccessible even when no conversation is open', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    try {
      const view = renderPage({ panel: 'conversations', mobilePanelObscured: true, conversationOpen: false,
        conversationList: <button type="button">Existing conversation</button> });
      const panel = view.container.querySelector('[data-nc-mobile-panel]')!;
      expect(panel.hasAttribute('inert')).toBe(true);
      expect(panel.getAttribute('aria-hidden')).toBe('true');
    } finally { cleanup(); vi.unstubAllGlobals(); }
  });

  it('renders whatever panel it is handed, and closes when that becomes null', () => {
    const props = {
      mobilePanelObscured: false,
      track: track(), terminals: [terminalFixture({ id: 'k1', title: 'Build log' })], existingSessionIds: new Set(['k1']), tasks: [],
      canReopenTrack: false, canCloseTrack: false, onRenameTrack: vi.fn(), closedControl: { pending: false, setClosed: () => Promise.resolve(true), feedback: { error: null, clear: () => undefined, run: () => Promise.resolve(true) } }, onDeleteTrack: vi.fn(), onTrackDeleted: vi.fn(),
    };
    const { container, rerender } = render(<TrackPage {...props} panel="cards" />);
    expect(container.querySelector('[data-nc-mobile-page]')?.getAttribute('data-nc-mobile-page')).toBe('open');
    expect(screen.getByRole('heading', { name: 'Terminals' })).toBeTruthy();
    rerender(<TrackPage {...props} panel={null} />);
    expect(container.querySelector('[data-nc-mobile-page]')?.getAttribute('data-nc-mobile-page')).toBe('closed');
  });

  it('folds the empty Workbench and describes it when expanded', async () => {
    renderPage({ terminals: [] });
    const workbench = screen.getByRole('button', { name: 'Terminals' });
    expect(workbench.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('No terminals yet')).toBeNull();
    await userEvent.click(workbench);
    expect(screen.getByText('No terminals yet')).toBeTruthy();
  });

  it('labels a card by its title and keeps the kind beside it', () => {
    renderPage({ terminals: [terminalFixture({ id: 'k1', title: 'Build log' })] });
    expect(screen.getByText('Build log')).toBeTruthy();
    expect(screen.getByText('terminal')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Build log$/ })).toBeTruthy();
  });

  it('invokes onOpenCard with the wire id', async () => {
    const onOpenCard = vi.fn();
    renderPage({
      terminals: [terminalFixture({ id: 'k1', title: 'Build log' })],
      onOpenCard,
    });
    await userEvent.click(screen.getByRole('button', { name: /^Build log/ }));
    expect(onOpenCard).toHaveBeenCalledWith('k1');
  });

  it('offers no card control on the mobile page: the row is text, not a landing', async () => {
    const onOpenCard = vi.fn();
    renderPage({ terminals: [terminalFixture({ id: 'k1', title: 'Build log' })], onOpenCard });
    await openCards();
    const panel = document.querySelector('[data-nc-mobile-panel]');
    expect(panel?.textContent).toContain('Build log');
    expect(within(panel as HTMLElement).queryByRole('button', { name: /Build log/ })).toBeNull();
    expect(onOpenCard).not.toHaveBeenCalled();
    expect(document.querySelector('[data-nc-mobile-page]')?.getAttribute('data-nc-mobile-page')).toBe('open');
    await userEvent.click(screen.getByRole('button', { name: 'Back to Report' }));
    expect(document.querySelector('[data-nc-mobile-page]')?.getAttribute('data-nc-mobile-page')).toBe('closed');
  });

  it('offers no delete when the caller supplies no onDeleteCard', () => {
    renderPage({ terminals: [terminalFixture({ id: 'k1', title: 'Build log' })] });
    expect(screen.queryByRole('button', { name: 'Delete terminal Build log' })).toBeNull();
  });

  it('invokes onDeleteCard with the wire id of the row it sits on', async () => {
    const onDeleteCard = vi.fn<NonNullable<TrackPageProps['onDeleteCard']>>();
    const onOpenCard = vi.fn();
    renderPage({
      terminals: [terminalFixture({ id: 'k1', title: 'Build log' }), terminalFixture({ id: 'k2', title: 'Notes' })],
      onDeleteCard,
      onOpenCard,
    });
    await userEvent.click(screen.getByRole('button', { name: 'Actions for Notes' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete terminal Notes' }));
    expect(onDeleteCard).toHaveBeenCalledWith('k2', expect.objectContaining({ kind: 'anchor' }));
    const origin = onDeleteCard.mock.calls[0][1];
    if (origin.kind !== 'anchor') throw new Error('Expected the owned context row source');
    expect(origin.anchor.ref.current?.contains(screen.getByRole('button', { name: 'Actions for Notes' }))).toBe(true);
    expect(onDeleteCard).toHaveBeenCalledTimes(1);
    // The row button itself must not have fired: the delete is a sibling of it, so one gesture cannot do two things.
    expect(onOpenCard).not.toHaveBeenCalled();
  });

  it('does not apologise for unbuilt slices in the card panel', () => {
    const { container } = renderPage({ terminals: [terminalFixture({ id: 'k1' })] });
    expect(container.textContent).not.toMatch(/later slice/i);
  });
});

describe('TrackPage delete', () => {
  it('does not open the confirm until the delete button is pressed', () => {
    renderPage();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('uses the shared destructive copy', async () => {
    renderPage();
    await openDesktopTrackActions();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete track' }));
    expect(screen.getByRole('dialog', { name: 'Delete this track?' })).toBeTruthy();
    expect(screen.getByText(/This cannot be undone/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete track' })).toBeTruthy();
  });

  it('cancelling closes the confirm without deleting', async () => {
    const onDeleteTrack = vi.fn();
    renderPage({ onDeleteTrack });
    await openDesktopTrackActions();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete track' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDeleteTrack).not.toHaveBeenCalled();
  });

  it('confirming calls onDeleteTrack and closes', async () => {
    const onDeleteTrack = vi.fn(() => Promise.resolve());
    renderPage({ onDeleteTrack });
    await openDesktopTrackActions();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete track' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete track' }));
    expect(onDeleteTrack).toHaveBeenCalledTimes(1);
    await screen.findByRole('button', { name: /^Track actions for / });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the desktop Planner entry', () => {
  it('omits the redundant header Discuss button even when conversation callbacks are supplied', () => {
    renderPage({ onReply: vi.fn(), onStartConversation: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Discuss' })).toBeNull();
  });

});

it('does not mount the mobile Chat entry on desktop', () => {
  renderPage({ onStartConversation: vi.fn() });
  expect(document.querySelector('[data-nc-mobile-report-chat]')).toBeNull();
});

it('hides the mobile Chat entry while a conversation or another panel obscures Report', () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  renderPage({ onStartConversation: vi.fn(), conversationOpen: true });
  expect(document.querySelector('[data-nc-mobile-report-chat]')).toBeNull();
  cleanup();
  renderPage({ onStartConversation: vi.fn(), mobilePanelObscured: true });
  expect(document.querySelector('[data-nc-mobile-report-chat]')).toBeNull();
});

describe('header terminal entry when the desktop panel is hidden', () => {
  it('exposes a single New terminal button in the header when hideEmptyPanel hides the desktop panel', async () => {
    const onCreateTerminal = vi.fn();
    renderPage({
      hideEmptyPanel: true,
      cardsAction: <button type="button">New terminal</button>,
      onCreateTerminal,
    });
    const buttons = screen.getAllByRole('button', { name: 'New terminal' });
    expect(buttons).toHaveLength(1);
    const button = buttons[0];
    expect(button.closest('header')).not.toBeNull();
    const panelSurface = document.querySelector('[data-nc-desktop-panel]')!;
    expect(panelSurface.getAttribute('aria-hidden')).toBe('true');
    expect(panelSurface.hasAttribute('inert')).toBe(true);
    await userEvent.click(button);
    expect(onCreateTerminal).toHaveBeenCalledTimes(1);
    expect(onCreateTerminal).toHaveBeenCalledWith(button);
  });

  it('keeps the desktop panel inaccessible without showing the header entry during reportHidden or a file overlay', () => {
    const onCreateTerminal = vi.fn();
    renderPage({
      reportHidden: true,
      cardsAction: <button type="button">New terminal</button>,
      onCreateTerminal,
    });
    expect(screen.queryByRole('button', { name: 'New terminal' })).toBeNull();
    const panelSurface = document.querySelector('[data-nc-desktop-panel]')!;
    expect(panelSurface.getAttribute('aria-hidden')).toBe('true');
    expect(panelSurface.hasAttribute('inert')).toBe(true);

    cleanup();
    renderPage({
      hideEmptyPanel: true,
      cardsAction: <button type="button">New terminal</button>,
      onCreateTerminal,
      fileViewer: { label: 'missing.md', fullPath: '/repo/missing.md', render: () => <p>Missing</p>, onClose: vi.fn() },
    });
    expect(screen.queryByRole('button', { name: 'New terminal' })).toBeNull();
  });

  it('disables activation while terminal creation is pending without losing focusability', async () => {
    const onCreateTerminal = vi.fn();
    renderPage({ hideEmptyPanel: true, onCreateTerminal, creatingTerminal: true });
    const button = screen.getByRole('button', { name: 'New terminal' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(button);
    expect(onCreateTerminal).not.toHaveBeenCalled();
  });

  it('omits the header New terminal button when the desktop panel is visible or on compact viewports', () => {
    const onCreateTerminal = vi.fn();
    renderPage({
      hideEmptyPanel: false,
      reportHidden: false,
      cardsAction: <button type="button">New terminal</button>,
      onCreateTerminal,
    });
    const panelButton = screen.getByRole('button', { name: 'New terminal' });
    expect(panelButton.closest('header')).toBeNull();
    expect(panelButton.closest('[data-nc-desktop-panel]')).not.toBeNull();

    cleanup();
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    renderPage({ hideEmptyPanel: true, onCreateTerminal });
    expect(screen.queryByRole('button', { name: 'New terminal' })).toBeNull();
  });
});
