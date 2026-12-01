import { describe, expect, it } from 'vitest';

import type { ReportTaskRow } from '../domain/track-task-inventory.js';
import { NEUTRAL_ACTIVITY } from '../domain/track.js';
import type { TerminalDto } from '../api/perga-v1.js';
import { deriveTrackPageView, progressStatusLabel, taskStatusPhrase, type TrackPageActivity } from './track-page.js';

function task(overrides: Partial<ReportTaskRow> = {}): ReportTaskRow {
  return {
    blockId: 'b1',
    key: 'alpha-task',
    state: 'ready',
    declaration: null,
    status: null,
    statusDetail: null,
    kind: null,
    workerCardId: null,
    pendingReason: null,
    ...overrides,
  };
}

function tasksModule(tasks: readonly ReportTaskRow[], activity: TrackPageActivity = NEUTRAL_ACTIVITY) {
  return deriveTrackPageView({ terminals: [], tasks, activity, existingSessionIds: new Set() }).rowModules[0];
}

function terminal(id: string, overrides: Partial<TerminalDto> = {}): TerminalDto {
  return { id, trackId: 'track', title: 'Shell', cwd: '/tmp', createdAtMs: 0, status: 'running', ...overrides };
}

it('derives the terminal inventory with its title, session status, and actions', () => {
  const view = deriveTrackPageView({
    terminals: [terminal('trm_shell', { status: 'failed', sessionId: 'ses_owner' })],
    tasks: [], existingSessionIds: new Set(), activity: NEUTRAL_ACTIVITY,
  });
  expect(view.rowModules.map(module => [module.title, module.empty])).toEqual([
    ['Tasks', 'No tasks yet'], ['Terminals', 'No terminals yet'],
  ]);
  expect(view.desktop.rowModules[1].rows).toMatchObject([{
    id: 'tool:trm_shell', title: 'Shell', kind: 'terminal',
    status: { token: 'failed', phrase: 'session failed' },
    actions: [
      { kind: 'open-card', cardId: 'trm_shell', label: null, hint: null, description: 'session failed' },
      { kind: 'delete-card', cardId: 'trm_shell', label: 'Delete terminal Shell', hint: 'Delete terminal', description: null },
    ],
  }]);
});

describe('deriveTrackPageView tasks', () => {
  it('names a task by its key and carries the block it reveals', () => {
    const [row] = tasksModule([task({ blockId: 'block-3', key: 'gate-alpha' })]).rows;

    expect(row.id).toBe('block-3');
    expect(row.title).toBe('gate-alpha');
    expect(row.actions).toEqual([{
      kind: 'reveal-block',
      blockId: 'block-3',
      label: null,
      hint: null,
      description: null,
    }]);
  });

  it('keeps the worker’s identity for the activity verdict from the current execution', () => {
    const activity: TrackPageActivity = { cards: { 'card-9': 'failed', 'card-7': 'working' } };
    const [failed, working] = tasksModule([
      task({ blockId: 'b-f', key: 'k-f', kind: 'claude', workerCardId: 'card-9', status: 'running' }),
      { ...task({ blockId: 'b-w', key: 'k-w', kind: 'codex', workerCardId: 'stale', status: 'dispatched' }), execution: {
        sessionId: 'a1', runCount: 1, createdAtMs: 1000, finishedAtMs: null, status: 'running', label: 'Running', statusDetail: null,
        workerCardId: 'card-7', blockingReason: null,
      } },
     ], activity).rows;

    expect(failed.activity).toBe('failed');
    expect(failed.actions.map((action) => action.kind)).toEqual(['reveal-block']);
    expect(working.activity).toBe('working');
    expect(working.actions.map((action) => action.kind)).toEqual(['reveal-block']);
  });

  it('strikes the declaration badge of a withdrawn task and no other', () => {
    const [unreadable, withdrawn] = tasksModule([
      task({ blockId: 'b-w', state: 'withdrawn', declaration: 'Withdrawn' }),
      task({ blockId: 'b-u', state: 'unreadable', declaration: 'Unreadable' }),
    ]).rows;

    expect(withdrawn.badges).toEqual([{ id: 'declaration', text: 'Withdrawn', struck: true }]);
    expect(unreadable.badges).toEqual([{ id: 'declaration', text: 'Unreadable', struck: false }]);
  });

  it('uses the server-provided pending reason as the reveal hover and not row copy', () => {
    const [row] = tasksModule([task({
      status: 'pending',
      pendingReason: {
        message: 'Track busy',
      },
    })]).rows;
    expect(row.badges).toEqual([]);
    expect(row.status).toEqual({ token: 'pending', phrase: 'pending — Track busy', detail: 'Track busy' });
    expect(row.actions[0]?.hint).toBe('Track busy');
    expect(row.actions[0]?.description).toBe('pending — Track busy');
  });

  /* `deriveReportTasks` never emits a row with both, so the load-bearing property here is the negative one:
   * this derivation holds no precedence of its own. */
  it('reads declaration and status independently, imposing no precedence of its own', () => {
    const [row] = tasksModule([task({
      declaration: 'Not ready',
      status: 'running',
      statusDetail: null,
    })]).rows;

    expect(row.badges).toEqual([{ id: 'declaration', text: 'Not ready', struck: false }]);
    expect(row.status).toEqual({ token: 'running', phrase: 'running', detail: null });
  });

  it('carries the task’s worker kind, and null when the declaration names none', () => {
    const [typed, untyped] = tasksModule([
      task({ blockId: 'b-t', kind: 'codex' }),
      task({ blockId: 'b-u', kind: null }),
    ]).rows;

    expect(typed.kind).toBe('codex');
    expect(untyped.kind).toBeNull();
  });

  it('has no status when the row may report no run', () => {
    const [row] = tasksModule([task({ status: null, statusDetail: 'ignored' })]).rows;

    expect(row.status).toBeNull();
  });

  it('keeps the kernel’s reason in the phrase while the token stays the bare word', () => {
    const [row] = tasksModule([task({ status: 'failed', statusDetail: 'track is not a git repository' })]).rows;

    expect(row.status).toEqual({
      token: 'failed',
      phrase: 'failed — track is not a git repository',
      detail: 'track is not a git repository',
    });
  });
});

describe('taskStatusPhrase', () => {
  it('is the bare status when the kernel gave no reason', () => {
    expect(taskStatusPhrase('running', null)).toBe('running');
  });

  it('appends the reason to the status, never substituting it', () => {
    expect(taskStatusPhrase('failed', 'boom')).toBe('failed — boom');
  });
});

/* The card's task status is keyed by the worker's identity, so it holds for a card the board cannot draw too. */
it('separates an execution label from its actual explanation', () => {
  const execution = { sessionId: 'a1', runCount: 1, createdAtMs: 1000, finishedAtMs: null, status: 'failed', label: 'Failed',
    statusDetail: 'Gate exited with code 1', workerCardId: null, blockingReason: null };
  const [detailed, labelOnly] = tasksModule([
    { ...task({ blockId: 'detail' }), execution },
    { ...task({ blockId: 'label' }), execution: { ...execution, statusDetail: null } },
  ]).rows;
  expect(detailed.status).toEqual({ token: 'failed', phrase: 'Failed — Gate exited with code 1', detail: 'Gate exited with code 1' });
  expect(labelOnly.status).toEqual({ token: 'failed', phrase: 'Failed', detail: null });
});

it('keeps shared-worker activity on the current task without reviving its history', () => {
  const view = deriveTrackPageView({ existingSessionIds: new Set(["shared"]), terminals: [],
    tasks: [task({ blockId: 'old', key: 'Old task', kind: 'codex', status: 'done', workerCardId: 'shared' }),
      task({ blockId: 'current', key: 'Current task', kind: 'codex', status: 'running', workerCardId: 'shared' })],
    activity: { cards: { shared: 'input' } } });
  const rows = view.desktop.rowModules[0].rows;
  const current = rows.find(row => row.id === 'task:current')!;
  const old = rows.find(row => row.id === 'task:old')!;
  expect(current.activity).toBe('attention');
  expect(current.actions.map(action => action.kind)).toEqual(['reveal-block']);
  expect(old.activity).toBeNull();
  expect(old.status?.token).toBe('done');
  expect(old.actions.map(action => action.kind)).toEqual(['reveal-block']);
});


it('orders live terminals before ended terminals and uses recency within each phase', () => {
  const view = deriveTrackPageView({
    terminals: [
      terminal('old', { createdAtMs: 100 }),
      terminal('latest', { createdAtMs: 600 }),
      terminal('failed', { status: 'failed', exitedAtMs: 900 }),
      terminal('finished', { status: 'exited', exitedAtMs: 700 }),
    ],
    existingSessionIds: new Set(), tasks: [], activity: NEUTRAL_ACTIVITY,
  });
  expect(view.desktop.rowModules[1].rows.map(row => row.id))
    .toEqual(['tool:latest', 'tool:old', 'tool:failed', 'tool:finished']);
});

it('uses attempt end evidence for finished tasks without borrowing a reused worker’s later activity', () => {
  const ended = (blockId: string, finish: number | null): ReportTaskRow => ({ ...task({ blockId, kind: 'codex', status: 'done', workerCardId: 'shared' }),
    ...(finish === null ? {} : { execution: { sessionId: blockId, runCount: 1, status: 'done', label: 'Completed',
      statusDetail: null, blockingReason: null, workerCardId: 'shared', createdAtMs: 0, finishedAtMs: finish } }),
  });
  const view = deriveTrackPageView({ existingSessionIds: new Set(["shared"]), terminals: [],
    tasks: [ended('old', 100), ended('unknown-a', null), ended('recent', 500), ended('unknown-b', null),
      task({ blockId: 'current', kind: 'codex', status: 'running', workerCardId: 'shared' })],
    activity: NEUTRAL_ACTIVITY,
  });
  expect(view.desktop.rowModules[0].rows.map(row => row.id))
    .toEqual(['task:current', 'task:recent', 'task:old', 'task:unknown-a', 'task:unknown-b']);
});

it('retains zero timestamps and preserves terminal order on ties', () => {
  const view = deriveTrackPageView({ existingSessionIds: new Set(), terminals: [terminal('zero-a'), terminal('zero-b')],
    tasks: [], activity: NEUTRAL_ACTIVITY });
  expect(view.desktop.rowModules[1].rows.map(row => row.id)).toEqual(['tool:zero-a', 'tool:zero-b']);
});

it('describes a live turn_pending state as working', () => {
  const view = deriveTrackPageView({ existingSessionIds: new Set(), terminals: [terminal('shell', { status: 'turn_pending' })],
    tasks: [], activity: NEUTRAL_ACTIVITY });
  expect(progressStatusLabel(view.desktop.rowModules[1].rows[0])).toBe('Working');
});

it('keeps an empty desktop terminal inventory beside Progress', () => {
  const view = deriveTrackPageView({ existingSessionIds: new Set(), terminals: [], tasks: [], activity: NEUTRAL_ACTIVITY });
  expect(view.desktop.rowModules.map(module => [module.title, module.rows])).toEqual([['Progress', []], ['Terminals', []]]);
  expect(view.rowModules.map(module => module.title)).toEqual(['Tasks', 'Terminals']);
});
