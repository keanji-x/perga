import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { SessionSearchItemDto } from '../../../../core/api/generated/wire.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { ApiError } from '../../../../core/domain/failure-class.ts';
import { searchSessionsOperation } from '../../../../core/domain/session-search.ts';
import { SessionSearchPalette, type SessionSearchScope } from '../../features/chat/session-search/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useConversationCommands } from '../conversations/public.tsx';
import { runOperation } from '../providers/query-operation.ts';
import { useGo, type NavTarget } from '../router/navigation.ts';

export type ActiveSearchTrack = Readonly<{ trackId: string; areaId: string; isSystemArea: boolean }>;

const trackScopes = Object.freeze(['all', 'area', 'track'] as const);
const systemTrackScopes = Object.freeze(['all', 'track'] as const);
const globalScopes = Object.freeze(['all'] as const);

function waitForSearchPause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Search was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 140);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function sessionDestination(item: SessionSearchItemDto): NavTarget {
  const openSession = { trackId: item.trackId, sessionId: item.sessionId };
  switch (item.trackKind) {
    case 'daily': return item.dailyDate === null ? { name: 'today', view: 'today', openSession }
      : { name: 'today', day: item.dailyDate, openSession };
    case 'memory': return item.memoryAreaId === null ? { name: 'memory', openSession }
      : { name: 'area-memory', areaId: item.memoryAreaId, openSession };
    case 'track': return { name: 'track', trackId: item.trackId, openSession };
  }
}

/** Owns the search only for one palette lifetime. Every query key contains its full cursor scope. */
export function SessionSearchHost({ activeTrack, transport, unauthorized, onClose, nowMs }: Readonly<{
  activeTrack: ActiveSearchTrack | null;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  onClose: () => void;
  nowMs?: number;
}>) {
  const go = useGo();
  const queryClient = useQueryClient();
  const { requestOpen } = useConversationCommands();
  const [input, setInput] = useState('');
  const [scope, setScope] = useState<SessionSearchScope>('all');
  const scopes = activeTrack === null ? globalScopes : activeTrack.isSystemArea ? systemTrackScopes : trackScopes;
  const q = input.trim();
  const filter = activeTrack === null ? {} : scope === 'area' ? { areaId: activeTrack.areaId }
    : scope === 'track' ? { trackId: activeTrack.trackId } : {};
  const queryKey = ['session-search', q, filter] as const;
  const lookup = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam: cursor, signal }) => {
      if (q !== '' && cursor === undefined) await waitForSearchPause(signal);
      return runOperation(transport, searchSessionsOperation({ ...filter, q, cursor }, signal), unauthorized);
    },
    getNextPageParam: page => page.nextCursor ?? undefined,
    staleTime: 15_000,
    gcTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const items = [...new Map(lookup.data?.pages.flatMap(page => page.items.map(item => [item.sessionId, item] as const))).values()];
  const loadMore = () => { void lookup.fetchNextPage(); };
  const failure = lookup.error instanceof ApiError ? lookup.error.failure : null;
  const expiredCursor = lookup.isFetchNextPageError && failure?.kind === 'http'
    && failure.status === 400 && failure.code === 'invalid_argument';
  const error = expiredCursor ? 'Search results expired. Retry to reload.'
    : lookup.isFetchNextPageError ? 'Could not load more conversations.'
      : lookup.isError || lookup.isPaused ? 'Could not search conversations.' : null;
  const retry = () => {
    if (expiredCursor) void queryClient.resetQueries({ queryKey, exact: true });
    else if (lookup.isFetchNextPageError) loadMore();
    else void lookup.refetch();
  };
  return <SessionSearchPalette input={input} onInputChange={setInput}
    scope={scope} scopes={scopes} onScopeChange={setScope} items={items} nowMs={nowMs}
    loading={lookup.isFetching && lookup.data === undefined} loadingMore={lookup.isFetchingNextPage}
    error={error} onRetry={retry}
    onLoadMore={lookup.hasNextPage ? loadMore : undefined}
    onChoose={item => {
      onClose();
      if (item.trackId === activeTrack?.trackId) requestOpen(item.sessionId, { focusComposer: true });
      else go(sessionDestination(item));
    }}
    onClose={onClose} />;
}
