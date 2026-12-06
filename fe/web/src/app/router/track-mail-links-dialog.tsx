import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { NewMailLinkDialog, TrackMailLinksPanel } from '../../features/track/mail-links/public.tsx';
import type { DialogOrigin } from '../../ui/dialog/public.tsx';
import { useTrackMailLinkMutations, useTrackMailLinks } from '../providers/track-mail-links.ts';

export function useTrackMailLinksRoute({
  transport, unauthorized, trackId, enabled, dialogOrigin, onCloseDialog,
}: {
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  trackId: string;
  enabled: boolean;
  dialogOrigin?: DialogOrigin;
  onCloseDialog: () => void;
}) {
  const list = useTrackMailLinks(transport, trackId, unauthorized, enabled);
  const { create, revoke } = useTrackMailLinkMutations(transport, trackId, unauthorized);
  const activeCount = list.data?.links.filter(link => link.revokedAtMs === null).length ?? 0;

  const panel = enabled && activeCount > 0 ? (
    <TrackMailLinksPanel
      data={list.data}
      revoke={{
        submit: linkId => { revoke.mutate(linkId); },
        linkId: revoke.variables,
        pending: revoke.isPending,
        error: revoke.isError ? 'Revocation could not be confirmed.' : undefined,
      }}
    />
  ) : undefined;

  const dialog = enabled && dialogOrigin !== undefined ? (
    <NewMailLinkDialog
      origin={dialogOrigin}
      publicOrigin={list.data?.publicOrigin ?? null}
      onClose={onCloseDialog}
      create={{
        submit: (label, readDraft, onCreated) => create.mutate({ label, readDraft, onCreated }),
        pending: create.isPending,
        error: create.isError ? 'Link creation could not be confirmed.' : undefined,
      }}
    />
  ) : undefined;

  return { panel, dialog, hasActiveLinks: enabled && activeCount > 0 };
}
