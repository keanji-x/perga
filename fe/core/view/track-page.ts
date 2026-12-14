// The track page's panel view model, derived once for every viewport; the desktop and mobile
// painters render from it and this file is the authority on the rules and the action wording.

import { groupPanelRows, panelRowGroup, progressRowFinished } from './panel-groups.js';
import { activityLabelOf, cardActivityOf, cardActivityState, type CardActivity, type ActivityState, type WorkingKind } from '../domain/activity.js';
import { boundedStatusDetail, type ReportTaskRow } from '../domain/track-task-inventory.js';
import { taskStatusLabel } from '../domain/task-recovery.js';

import type { TerminalDto } from '../api/perga-v1.js';
import type { PanelRow, RowAction, RowBadge, InventoryModuleView, TrackPageView } from './panel.js';

/** The track's per-card verdicts — the only input a row's `activity` is derived from; typed as the field alone so a caller cannot hand in a lifecycle by accident. */
export type TrackPageActivity = Readonly<{ cards: Readonly<Record<string, CardActivity>> }>;

/** A row's indicator state for one card, or `null` when the kernel said nothing about it. No `unread`: cards carry no read receipt. */
function rowActivity(activity: TrackPageActivity, cardId: string | null) {
  if (cardId === null) return null;
  const verdict = cardActivityOf(activity, cardId);
  return verdict === null ? null : cardActivityState(verdict);
}

/** Background execution is observed; these words do not request action from the user. */
export function executionActivityLabelOf(state: PanelRow['activity'], workingKind?: WorkingKind): string | null {
  if (state === null) return null;
  if (state === 'failed') return 'Execution failed';
  if (state === 'attention') return 'Execution awaiting input';
  return activityLabelOf(state, workingKind);
}

export function progressWorkingKind(row: PanelRow): WorkingKind {
  return row.kind === 'flow_watch' && row.status?.token === 'running' ? 'watch' : 'flow';
}

/** Keep card metadata distinct from the observed run phase, including sessionless tasks. */
export function progressActivity(row: PanelRow): ActivityState {
  if (row.activity === 'failed' || row.activity === 'attention') return row.activity;
  const group = panelRowGroup(row, 'work');
  switch (group) {
    case 'failed': case 'attention': case 'working': return group;
    default: return row.activity ?? 'quiet';
  }
}

/** A compact observed phase. Detailed task and Worker evidence remain separate descriptions. */
export function progressStatusLabel(row: PanelRow): string | null {
  if (row.status === null) return row.badges.find(badge => badge.id === 'declaration')?.text ?? null;
  switch (row.status.token) {
    case 'done': case 'completed': case 'succeeded': case 'exited': return 'Finished';
    case 'starting': return 'Starting';
    case 'idle': return 'Idle';
    case 'turn_pending': return 'Working';
    case 'cancelled': return 'Canceled';
    case 'superseded': return 'Superseded';
    case 'withdrawn': return 'Withdrawn';
    default: return taskStatusLabel(row.status.token);
  }
}

/** The status word first and always; the kernel's reason is appended, never substituted. */
export function taskStatusPhrase(status: string, detail: string | null): string {
  return detail === null ? status : `${status} — ${detail}`;
}

function terminalRow(terminal: TerminalDto, activity: TrackPageActivity): PanelRow {
  const { id, title, status } = terminal;
  const name = title || 'Terminal';
  const phrase = `session ${status}`;
  return {
    id,
    title: name,
    kind: 'terminal',
    badges: [{ id: 'session', text: 'session', struck: false }],
    status: { token: status, phrase, detail: null },
    activity: rowActivity(activity, id),
    actions: [
      { kind: 'open-card', cardId: id, label: null, hint: null, description: phrase },
      { kind: 'delete-card', cardId: id, label: `Delete terminal ${name}`, hint: 'Delete terminal', description: null },
    ],
  };
}

function taskWorkerId(task: ReportTaskRow): string | null {
  return task.execution === undefined ? task.workerCardId : task.execution.workerCardId;
}

/** The current task run's status: the loaded execution history when there is one, else the report's verdict. */
function taskCurrentStatus(task: ReportTaskRow): string | null {
  return task.execution?.status ?? task.status;
}

function taskRow(task: ReportTaskRow, activity: TrackPageActivity): PanelRow {
  const workerId = taskWorkerId(task);
  const currentStatus = taskCurrentStatus(task);
  const badges: RowBadge[] = task.execution === undefined && task.declaration !== null
    ? [{ id: 'declaration', text: task.declaration, struck: task.state === 'withdrawn' }]
    : [];
  const reason = task.execution === undefined ? task.pendingReason?.message ?? null : task.execution.blockingReason;
  const sourceDetail = task.execution === undefined ? task.statusDetail : boundedStatusDetail(task.execution.statusDetail);
  const detail = [sourceDetail, reason].filter(Boolean).join(' — ') || null;
  const status = currentStatus !== null
    ? {
        token: currentStatus,
        phrase: taskStatusPhrase(task.execution?.label ?? currentStatus, detail),
        detail,
      }
    : null;
  const actions: RowAction[] = [{
    kind: 'reveal-block',
    blockId: task.blockId,
    label: null,
    hint: reason,
    description: status?.phrase ?? reason,
  }];
  return {
    id: task.blockId,
    title: task.key,
    kind: task.kind,
    badges,
    status,
    activity: rowActivity(activity, workerId),
    actions,
  };
}

/** Active terminals precede ended terminals, with most recent activity first. */
export function orderTerminals(terminals: readonly TerminalDto[]): TerminalDto[] {
  const ended = (status: TerminalDto['status']) => status === 'exited' || status === 'failed' || status === 'superseded';
  return terminals.toSorted((left, right) => Number(ended(left.status)) - Number(ended(right.status))
    || (right.exitedAtMs ?? right.createdAtMs) - (left.exitedAtMs ?? left.createdAtMs));
}

/** Report tasks retain their source rows after a worker is removed from Progress. */
export function deriveTrackPageView(input: Readonly<{
  terminals: readonly TerminalDto[];
  existingSessionIds: ReadonlySet<string>;
  tasks: readonly ReportTaskRow[];
  activity: TrackPageActivity;
}>): Readonly<{ rowModules: readonly InventoryModuleView[]; desktop: TrackPageView }> {
  const taskRows = groupPanelRows(input.tasks.map(task => taskRow(task, input.activity)), 'tasks').flatMap(group => group.rows);
  const tasksByBlock = new Map(input.tasks.map(task => [task.blockId, task]));
  const currentByWorker = new Map<string, PanelRow>();
  for (const row of taskRows) {
    const workerId = taskWorkerId(tasksByBlock.get(row.id)!);
    if (workerId === null) continue;
    const previous = currentByWorker.get(workerId);
    if (previous === undefined || (previous.status === null && row.status !== null)) currentByWorker.set(workerId, row);
  }
  const workRows = taskRows.flatMap(row => {
    const task = tasksByBlock.get(row.id)!;
    const workerId = taskWorkerId(task);
    if (workerId !== null && !input.existingSessionIds.has(workerId)) return [];
    const current = workerId === null || currentByWorker.get(workerId)?.id === row.id;
    return [{ row: { ...row, id: `task:${row.id}`, activity: current ? row.activity : null },
      recency: task.execution?.finishedAtMs ?? task.execution?.createdAtMs ?? null }];
  }).toSorted((left, right) => {
    const phase = Number(progressRowFinished(left.row)) - Number(progressRowFinished(right.row));
    if (phase !== 0) return phase;
    if (left.recency === null) return right.recency === null ? 0 : 1;
    if (right.recency === null) return -1;
    return right.recency - left.recency;
  }).map(entry => entry.row);

  const terminals: InventoryModuleView = { key: 'cards', title: 'Terminals', empty: 'No terminals yet',
    rows: input.terminals.map(terminal => terminalRow(terminal, input.activity)) };
  const terminalRows = new Map(terminals.rows.map(row => [row.id, row]));
  const tasks: InventoryModuleView = { key: 'tasks', title: 'Tasks', rows: taskRows, empty: 'No tasks yet' };
  return {
    rowModules: [tasks, terminals],
    desktop: { rowModules: [
      { key: 'work', title: 'Progress', empty: tasks.empty, rows: workRows },
      { ...terminals, rows: orderTerminals(input.terminals).map(terminal => {
        const row = terminalRows.get(terminal.id)!;
        return { ...row, id: `tool:${row.id}` };
      }) },
    ] },
  };
}
