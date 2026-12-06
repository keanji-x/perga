import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateTrackMailLinkResponseDto, TrackMailLinkDto, TrackMailLinksResponseDto } from '../../../../core/api/generated/wire.ts';
import { createTrackMailLinkOperation, listTrackMailLinksOperation, revokeTrackMailLinkOperation } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { mintIdempotencyKey } from './idempotency-key.ts';
import { useOnlineMutation } from './online-mutation.ts';
import { queryKeys } from './query-keys.ts';
import { runOperation } from './query-operation.ts';

export function useTrackMailLinks(
  transport: ApiTransportPort, trackId: string, unauthorized: UnauthorizedChannel, enabled = true,
) {
  return useQuery({
    queryKey: queryKeys.trackMailLinks(trackId),
    queryFn: ({ signal }) => runOperation(transport, { ...listTrackMailLinksOperation(trackId), signal }, unauthorized),
    enabled,
  });
}

export function useTrackMailLinkMutations(transport: ApiTransportPort, trackId: string, unauthorized: UnauthorizedChannel) {
  const client = useQueryClient();
  const filters = { queryKey: queryKeys.trackMailLinks(trackId), exact: true };

  function refresh(link?: TrackMailLinkDto, publicOrigin?: string | null) {
    // Fence older reads before applying a confirmed receipt and requesting a new list.
    void client.cancelQueries(filters);
    if (link !== undefined) {
      client.setQueryData<TrackMailLinksResponseDto>(filters.queryKey, previous => {
        if (previous === undefined) return publicOrigin === undefined ? undefined : { publicOrigin, links: [link] };
        const links = previous.links.some(row => row.id === link.id)
          ? previous.links.map(row => row.id === link.id ? link : row)
          : [link, ...previous.links];
        return { publicOrigin: publicOrigin === undefined ? previous.publicOrigin : publicOrigin, links };
      });
    }
    void client.invalidateQueries(filters);
  }

  const create = useOnlineMutation({
    mutationFn: async ({ label, readDraft, onCreated }: {
      label: string;
      readDraft: () => Readonly<{ linkId: string; token: string }>;
      onCreated: (receipt: CreateTrackMailLinkResponseDto) => void;
    }) => {
      const draft = readDraft();
      const { publicOrigin, link, token } = await runOperation(
        transport,
        createTrackMailLinkOperation(trackId, { label, linkId: draft.linkId, token: draft.token }, mintIdempotencyKey()),
        unauthorized,
      );
      // Only the open dialog receives the plaintext. Query and mutation results hold public metadata.
      onCreated({ publicOrigin, link, token });
      return { publicOrigin, link };
    },
    onSettled: receipt => { refresh(receipt?.link, receipt?.publicOrigin); },
  });
  const revoke = useOnlineMutation({
    mutationFn: (linkId: string) => runOperation(transport, revokeTrackMailLinkOperation(trackId, linkId), unauthorized),
    onSettled: link => { refresh(link); },
  });
  return { create, revoke };
}
