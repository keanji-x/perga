import { queryKeys } from './query-keys.ts';
import { useQueryClient } from '@tanstack/react-query';
import { useOnlineMutation } from './online-mutation.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { createTerminalOperation, deleteTerminalOperation, type NewTerminalBody } from '../../../../core/domain/track.ts';
import type { TerminalDto } from '../../../../core/api/perga-v1.ts';
import { cancelThenInvalidate } from '../events/query-refresh.ts';
import { deleteDone, runOperation } from './query-operation.ts';
export function useTrackToolMutations(transport: ApiTransportPort, unauthorized: UnauthorizedChannel) {
  const client = useQueryClient();
  /* Tool receipts go to the independent inventory. Cancellation synchronously fences
   * older reads; publishing stays inside the success callback. */
  const addToolToCache = (terminal: TerminalDto): void => {
    void client.cancelQueries({ queryKey: queryKeys.trackTools(terminal.trackId), exact: true });
    client.setQueryData(queryKeys.trackTools(terminal.trackId), (previous: TerminalDto[] | undefined) => {
      if (previous?.some((existing) => existing.id === terminal.id)) return previous;
      return [...(previous ?? []), terminal];
    });
    void client.invalidateQueries({ queryKey: queryKeys.trackTools(terminal.trackId), exact: true });
  };
  const createTerminal = useOnlineMutation({
    mutationFn: ({ trackId, body, key }: { trackId: string; body: NewTerminalBody; key: string }) =>
      runOperation(transport, createTerminalOperation(trackId, body, key), unauthorized),
    onSuccess: addToolToCache,
  });
  /* Delete drops the row from the tool cache before the refetch lands: leaving it on screen would keep
   * a PTY attached to a terminal the kernel has torn down. A delete answered done (404, `DELETE_FAILURES`) is gone the same
   * way. `onSettled`: an aborted wait says nothing about commit. */
  const dropTerminal = (_result: unknown, { trackId, terminalId }: { trackId: string; terminalId: string }) => {
    void client.cancelQueries({ queryKey: queryKeys.trackTools(trackId), exact: true });
    client.setQueryData(queryKeys.trackTools(trackId), (previous: TerminalDto[] | undefined) => {
      if (previous === undefined) return previous;
      const terminals = previous.filter((existing) => existing.id !== terminalId);
      return terminals.length === previous.length ? previous : terminals;
    });
  };
  const removeTerminal = useOnlineMutation({
    mutationFn: async ({ trackId, terminalId, signal }: { trackId: string; terminalId: string; signal?: AbortSignal }) => {
      return runOperation(transport, { ...deleteTerminalOperation(trackId, terminalId), signal }, unauthorized);
    },
    onSuccess: dropTerminal,
    onError: (error, variables) => { if (deleteDone(error)) dropTerminal(undefined, variables); },
    onSettled: (_result, _error, { trackId }) => {
      void cancelThenInvalidate(client, queryKeys.trackTools(trackId));
      void cancelThenInvalidate(client, queryKeys.overlaysByKind('track'));
    },
  });
  return {
    createTerminal: (trackId: string, body: NewTerminalBody, key: string) => createTerminal.mutateAsync({ trackId, body, key }),
    removeTerminal: async (trackId: string, terminalId: string, signal?: AbortSignal) => { await removeTerminal.mutateAsync({ trackId, terminalId, signal }); },
  };
}
