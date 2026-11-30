import { hashKey, type QueryClient } from '@tanstack/react-query';

import type { TrackAggregateSnapshotDto } from '../../../../core/api/perga-v1.ts';
import { queryKeys } from './query-keys.ts';

export function watchTrackFiles(
  client: QueryClient,
  trackId: string,
  onChange: () => void,
  watchUrl: string,
): () => void {
  let source: EventSource | undefined;
  let hasOpened = false;
  let windowBlurred = false;
  function onOpen() {
    if (hasOpened) onChange();
    else hasOpened = true;
  }

  function connect() {
    if (typeof EventSource === 'undefined') return;
    hasOpened = false;
    source = new EventSource(watchUrl);
    source.addEventListener('open', onOpen);
    source.addEventListener('changed', onChange);
  }
  function disconnect() {
    source?.removeEventListener('open', onOpen);
    source?.removeEventListener('changed', onChange);
    source?.close();
    source = undefined;
  }

  function onVisibility() {
    if (document.hidden) {
      disconnect();
    } else {
      if (source === undefined) connect();
      onChange();
    }
  }

  // The first focus can come from the file overlay itself during a cold load.
  function onBlur() { windowBlurred = true; }
  function onFocus() {
    if (!windowBlurred) return;
    windowBlurred = false;
    onChange();
  }

  if (!document.hidden) connect();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  const unsubscribe = watchCompletedTurns(client, trackId, onChange);

  return () => {
    disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    unsubscribe();
  };
}

function watchCompletedTurns(client: QueryClient, trackId: string, onChange: () => void): () => void {
  const queryKey = queryKeys.trackDetail(trackId);
  const queryHash = hashKey(queryKey);
  let sessions = client.getQueryData<TrackAggregateSnapshotDto>(queryKey)?.sessions;

  // The event bridge invalidates this Track snapshot on turn.completed.
  return client.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.action.type !== 'success'
      || event.query.queryHash !== queryHash) return;
    const next = client.getQueryData<TrackAggregateSnapshotDto>(queryKey)?.sessions;
    if (next === sessions) return;
    const previous = sessions;
    sessions = next;
    if (previous === undefined || next === undefined) return;
    const completed = new Map(previous.map(session => [session.id, session.lastNotifiableTurnAtMs ?? 0]));
    if (next.some(session => (session.lastNotifiableTurnAtMs ?? 0) > (completed.get(session.id) ?? 0))) onChange();
  });
}
