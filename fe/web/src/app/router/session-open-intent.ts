import { useNavigate, useRouter, useRouterState, type RouterHistory } from '@tanstack/react-router';
import { useEffect } from 'react';
import type { TrackAggregateSnapshotDto } from '../../../../core/api/perga-v1.ts';
import { useConversationCommands } from '../conversations/public.tsx';
import { useState } from '../../ui/state/public.ts';

/** A loaded Track consumes the matching entry's request once fresh track detail settles, including on Today and Memory aliases. */
export function useSessionOpenIntent(
  { track, sessions }: Pick<TrackAggregateSnapshotDto, 'track' | 'sessions'>,
  enabled: boolean,
  ready = true,
) {
  const location = useRouterState({ select: state => state.location });
  const router = useRouter();
  const navigate = useNavigate();
  const { requestOpen } = useConversationCommands();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    const intent = location.state.ncOpenSession;
    if (!enabled || !ready || intent?.trackId !== track.id) return;
    // An effect from a route that is losing the race to a later selection cannot replace that entry.
    const current = (router.history as RouterHistory).location;
    if (current.state.__TSR_key !== location.state.__TSR_key
      || current.state.ncOpenSession?.trackId !== intent.trackId
      || current.state.ncOpenSession?.sessionId !== intent.sessionId) return;
    void navigate({
      to: location.pathname,
      search: true,
      hash: true,
      replace: true,
      state: previous => {
        const next = { ...previous };
        delete next.ncOpenSession;
        return next;
      },
    });
    const found = sessions.some(session => session.id === intent.sessionId);
    setMissing(!found);
    if (found) requestOpen(intent.sessionId, { focusComposer: true });
  }, [enabled, location, navigate, ready, requestOpen, router, sessions, setMissing, track.id]);
  return { missing, dismiss: () => setMissing(false) };
}
