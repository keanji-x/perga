import { describe, expect, it } from 'vitest';
import type { ReportTaskRow } from '../domain/track-task-inventory.js';
import { NEUTRAL_ACTIVITY } from '../domain/track.js';
import { deriveTrackPageView } from './track-page.js';

const task = (blockId: string, workerCardId: string | null, status = 'done'): ReportTaskRow => ({
  blockId, key: blockId, state: 'ready', declaration: null, status, statusDetail: null,
  kind: 'terminal', workerCardId, pendingReason: null,
});

describe('Progress after worker deletion', () => {
  it.each(['done', 'failed', 'running'])('removes a %s worker entry while retaining its task source', status => {
    const tasks = [task('build', 'worker', status)];
    const before = deriveTrackPageView({ terminals: [], tasks,
      activity: NEUTRAL_ACTIVITY, existingSessionIds: new Set(['worker']) });
    expect(before.desktop.rowModules[0].rows.map(row => row.id)).toEqual(['task:build']);
    const after = deriveTrackPageView({ terminals: [], tasks, activity: NEUTRAL_ACTIVITY,
      existingSessionIds: new Set<string>() });
    expect(after.desktop.rowModules[0].rows).toEqual([]);
    expect(after.rowModules[0].rows.map(row => row.id)).toEqual(['build']);
  });

  it('keeps workers that exist that have a session but no terminal', () => {
    const view = deriveTrackPageView({ terminals: [], tasks: [task('headless-task', 'headless')],
      activity: NEUTRAL_ACTIVITY, existingSessionIds: new Set(['headless']) });
    expect(view.desktop.rowModules[0].rows.map(row => row.id)).toEqual(['task:headless-task']);
  });

  it('keeps tasks with no assigned worker', () => {
    const view = deriveTrackPageView({ terminals: [], tasks: [task('queued', null, 'pending'), task('spawn-failed', null, 'failed')],
      activity: NEUTRAL_ACTIVITY, existingSessionIds: new Set<string>() });
    expect(view.desktop.rowModules[0].rows.map(row => row.id)).toEqual(['task:queued', 'task:spawn-failed']);
  });

  it.each(['new-worker', null])('uses the current execution worker %s instead of the deleted verdict worker', workerCardId => {
    const current = { ...task('recovered', 'deleted-worker'), execution: {
      sessionId: 'attempt-2', runCount: 2, status: 'running', label: 'Running', statusDetail: null,
      workerCardId, blockingReason: null, createdAtMs: 1, finishedAtMs: null,
    } };
    const view = deriveTrackPageView({ terminals: [], tasks: [current],
      activity: NEUTRAL_ACTIVITY, existingSessionIds: new Set(['new-worker']) });
    expect(view.desktop.rowModules[0].rows.map(row => row.id)).toEqual(['task:recovered']);
  });

  it('removes shared deleted-worker entries and preserves other workers', () => {
    const view = deriveTrackPageView({ terminals: [],
      tasks: [task('older', 'deleted'), task('newer', 'deleted'), task('retained-task', 'retained')],
      activity: NEUTRAL_ACTIVITY, existingSessionIds: new Set(['retained']) });
    expect(view.desktop.rowModules[0].rows.map(row => row.id)).toEqual(['task:retained-task']);
    expect(view.rowModules[0].rows).toHaveLength(3);
  });
});
