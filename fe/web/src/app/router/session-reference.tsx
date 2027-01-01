import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import type { TrackAggregateSnapshotDto } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { agentSessionDtoToConversation, conversationDisplayTitle, isConversationMessage } from '../../../../core/domain/conversation.ts';
import { buildConversationTranscript, hideRolledBackTurns, sessionItemsPageDtoToConversationPage, sessionPreviewOperation } from '../../../../core/domain/conversation-display.ts';
import { compactRefQuote } from '../../../../core/domain/perga-ref.ts';
import { readFailureOf, readFailureText } from '../../../../core/domain/read-failure.ts';
import type { SessionLinkTarget } from '../../../../core/domain/report.ts';
import { Banner } from '../../ui/banner/public.tsx';
import { ErrorBox } from '../../ui/error-box/public.tsx';
import { LoadingStatus } from '../../ui/loading-status/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useConversationCommands } from '../conversations/public.tsx';
import { queryKeys } from '../providers/query-keys.ts';
import { runOperation } from '../providers/query-operation.ts';
import { useGo } from './navigation.ts';

const MISSING_CONVERSATION = 'This conversation could not be found.';

function failureStatus(error: unknown): number | undefined {
  const failure = readFailureOf(error);
  return failure?.kind === 'http' || failure?.kind === 'unauthorized' ? failure.status : undefined;
}

function sessionPreviewQueryOptions(transport: ApiTransportPort, sessionId: string, unauthorized: UnauthorizedChannel) {
  return {
    queryKey: queryKeys.sessionPreview(sessionId),
    // Clicking Open dismisses the hover observer while navigation can still be waiting on its read.
    queryFn: () => runOperation(transport, sessionPreviewOperation(sessionId), unauthorized),
    retry: (failureCount: number, error: unknown) => {
      const status = failureStatus(error);
      return status !== 401 && status !== 403 && status !== 404 && failureCount < 1;
    },
    staleTime: 15_000,
  };
}

export function SessionReferencePreview({ transport, unauthorized, target }: Readonly<{
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  target: SessionLinkTarget;
}>) {
  const query = useQuery(sessionPreviewQueryOptions(transport, target.sessionId, unauthorized));
  const status = failureStatus(query.error);
  if (status === 404) return <p>{MISSING_CONVERSATION}</p>;
  if (status === 403 || (query.data === undefined && (query.isError || query.isPaused))) {
    return <ErrorBox message={readFailureText(readFailureOf(query.error), 'Could not load conversation.')}
      onRetry={() => { void query.refetch(); }} />;
  }
  if (query.data === undefined) return <LoadingStatus>Loading conversation…</LoadingStatus>;

  const page = query.data;
  const conversation = agentSessionDtoToConversation(page.session);
  const { items } = sessionItemsPageDtoToConversationPage(target.sessionId, page, null);
  const latest = hideRolledBackTurns(buildConversationTranscript(items, null), page.turns)
    .filter(isConversationMessage)
    .filter(entry => (entry.author === 'human' || entry.author === 'you' || entry.author === 'agent') && entry.text.trim() !== '')
    .slice(-2);
  const activityStatus = conversation.archivedAt != null ? 'Archived' : page.state === 'running' ? 'Running' : null;
  return <>
    <h3>{conversationDisplayTitle(conversation)}</h3>
    <p>{conversation.isLead ? 'Lead' : 'Worker'}{activityStatus === null ? null : ` · ${activityStatus}`}</p>
    {latest.map(entry => <p key={entry.id}><strong>{entry.author === 'agent' ? 'Agent' : 'Human'}</strong> · {compactRefQuote(entry.text)}</p>)}
  </>;
}

export function useOpenSessionLink({ transport, unauthorized, currentTrackId, existingSessionIds }: Readonly<{
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  currentTrackId: string | null;
  existingSessionIds: ReadonlySet<string>;
}>) {
  const { requestOpen } = useConversationCommands();
  const queryClient = useQueryClient();
  const go = useGo();
  const [failure, setFailure] = useState<{ target: SessionLinkTarget; error: unknown } | null>(null);
  const openRequest = useRef(0);
  useEffect(() => () => { openRequest.current += 1; }, []);

  const openSessionLink = useCallback((target: SessionLinkTarget) => {
    const request = ++openRequest.current;
    setFailure(null);
    if (currentTrackId !== null && existingSessionIds.has(target.sessionId)) {
      requestOpen(target.sessionId, { focusComposer: false });
      return;
    }
    void queryClient.fetchQuery(sessionPreviewQueryOptions(transport, target.sessionId, unauthorized)).then(async page => {
      if (request !== openRequest.current) return;
      const trackId = page.session.trackId;
      const queryKey = queryKeys.trackDetail(trackId);
      if (trackId === currentTrackId) {
        await queryClient.refetchQueries({ queryKey, exact: true });
        if (request !== openRequest.current) return;
        requestOpen(target.sessionId, { focusComposer: false });
      } else {
        const cached = queryClient.getQueryData<TrackAggregateSnapshotDto>(queryKey);
        if (cached !== undefined && !cached.sessions.some(session => session.id === target.sessionId)) {
          void queryClient.invalidateQueries({ queryKey, exact: true });
        }
        go({ name: 'track', trackId, openSession: { trackId, sessionId: target.sessionId } });
      }
    }).catch((error: unknown) => {
      if (request === openRequest.current && failureStatus(error) !== 401) setFailure({ target, error });
    });
  }, [currentTrackId, existingSessionIds, go, queryClient, requestOpen, setFailure, transport, unauthorized]);

  const sessionLinkError = failure === null ? null : failureStatus(failure.error) === 404
    ? <Banner status="error" title={MISSING_CONVERSATION} onDismiss={() => setFailure(null)} />
    : <ErrorBox message={readFailureText(readFailureOf(failure.error), 'Could not open conversation.')}
      onRetry={() => openSessionLink(failure.target)} />;
  return { openSessionLink, sessionLinkError };
}
