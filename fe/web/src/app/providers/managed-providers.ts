import { queryKeys } from './query-keys.ts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { managedProviderProblem, managedProvidersOperation } from '../../../../core/domain/agent-providers.ts';
import { runOperation } from './query-operation.ts';


export function managedProvidersQueryOptions(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  targetId?: string,
) {
  return {
    queryKey: queryKeys.managedProviders(targetId),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      runOperation(transport, { ...managedProvidersOperation(false, targetId), signal }, unauthorized),
  };
}

/** Backend registrations own the menu membership; catalogs use their reported provider identity. */
export function useManagedProviders(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  enabled: boolean,
  targetId?: string,
) {
  const client = useQueryClient();
  const query = useQuery({ ...managedProvidersQueryOptions(transport, unauthorized, targetId), enabled });
  const answers = query.isError ? undefined : query.data;
  const recheck = async () => {
    const next = await runOperation(transport, managedProvidersOperation(true, targetId), unauthorized);
    client.setQueryData(queryKeys.managedProviders(targetId), next);
    return next;
  };
  const groups = (answers ?? []).map(({ availability, catalog }) => {
    const selectionProblem = managedProviderProblem(answers, availability.provider);
    return {
      provider: availability.provider, availability,
      catalog: selectionProblem === null ? catalog ?? null : null,
      selectionProblem,
    };
  });
  return { recheck, answers, groups };
}

/** New Track catalogs follow target-scoped registrations, including list/order changes. */
export function useManagedProviderCatalogs(transport: ApiTransportPort, unauthorized: UnauthorizedChannel, targetId: string) {
  const providers = useQuery(managedProvidersQueryOptions(transport, unauthorized, targetId));
  const catalogs = (providers.data ?? []).map(entry => entry.catalog ?? null);
  return { providers, catalogs };
}
