import { useQuery } from '@tanstack/react-query';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { availabilityOf } from '../../../../core/domain/agent-providers.ts';
import { FOLLOW_INSTALLATION_DEFAULT } from '../../../../core/domain/conversation.ts';
import { launchCatalog, plannerModels } from '../../../../core/domain/planner-models.ts';
import { providerAccount, providerPresentation } from '../../../../core/domain/provider-presentation.ts';
import { Banner } from '../../ui/banner/public.tsx';
import { Button } from '../../ui/button/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { agentProvidersQueryOptions, useAgentProvidersRecheck } from '../providers/agent-providers.ts';
import { appSettingsQueryOptions, usePatchAppSettings } from '../providers/app-settings.ts';
import { useManagedProviderCatalogs } from '../providers/managed-providers.ts';
import type { NewTrackSession } from './new-track-drafts.tsx';

type SavedChange = { targetId: string; provider: string; previous: string | null; rev: number; message: string };

/** Only the manual composer applies model preferences. Retries always reuse the submitted body. */
export function useNewTrackModels(transport: ApiTransportPort, unauthorized: UnauthorizedChannel,
  targetId: string, targetLabel: string, session: NewTrackSession) {
  const settings = useQuery({ ...appSettingsQueryOptions(transport, unauthorized), refetchOnMount: 'always' });
  const patch = usePatchAppSettings(transport, unauthorized);
  const [saved, setSaved] = useState<SavedChange | null>(null);
  const availability = useQuery(agentProvidersQueryOptions(transport, unauthorized, targetId));
  const { providers, catalogs } = useManagedProviderCatalogs(transport, unauthorized, targetId);
  const refresh = useAgentProvidersRecheck(transport, unauthorized, targetId);
  const defaults = plannerModels(settings.data, targetId);
  const savedProvider = settings.data?.values['planners.default_provider'];
  // Do not silently route a pinned model to a different account while its provider is offline.
  const defaultProvider = typeof savedProvider === 'string' && (defaults?.get(savedProvider)
    || availabilityOf(availability.data, savedProvider)?.status === 'ready')
    ? savedProvider : availability.data?.find(entry => entry.status === 'ready' && providerAccount(entry.provider).account === null)?.provider ?? 'codex';
  const provider = session.request?.body.provider ?? session.provider ?? defaultProvider;
  const pinned = defaults?.get(provider) ?? null;
  const selection = session.request ? {
    model: session.request.body.model ?? null, reasoning_effort: session.request.body.reasoningEffort ?? null,
  } : session.model ?? (pinned === null ? FOLLOW_INSTALLATION_DEFAULT : { model: pinned, reasoning_effort: null });

  const save = (id: string, model: string | null) => {
    if (!defaults || settings.isError) return;
    setSaved(null);
    const catalog = providers.data?.find(entry => entry.availability.provider === id)?.catalog;
    const name = catalog?.models.find(item => item.model === model)?.display_name ?? model;
    const scope = `${providerPresentation(id).label} on ${targetLabel}`;
    patch.save(defaults.change(id, model), snapshot => setSaved({
      targetId, provider: id, previous: defaults.get(id), rev: snapshot.rev,
      message: model === null ? `Removed the new Track default for ${scope}.`
        : `${name} is now the new Track default for ${scope}.`,
    }));
  };
  const groups = (providers.data ?? []).map((entry, index) => {
    const id = entry.availability.provider;
    const status = availabilityOf(availability.data, id);
    return {
      provider: id,
      catalog: launchCatalog(settings.isError ? undefined : settings.data, id, catalogs[index]),
      availability: status,
      acceptsUnavailableBlankTrack: entry.accepts_unavailable_blank_track,
      newTrackDefault: !defaults || settings.isError || status?.status !== 'ready' ? null : {
        model: defaults.get(id),
        saving: patch.saving,
        onChange: (model: string | null) => save(id, model),
      },
    };
  });

  const active = groups.find(group => group.provider === provider);
  const inherited = session.request === null && session.model === null;
  // An unreachable settings service must leave the existing provider fallback usable.
  // Once a preference is known, wait for its own target's catalog before sending it.
  const loading = inherited && pinned !== null && (availability.isPending || providers.isPending);
  const verified = !availability.isError && !providers.isError && active?.availability?.status === 'ready'
    && active.catalog?.source === 'live' && active.catalog.models.length > 0;
  const missing = inherited && pinned !== null && !loading
    && (!verified || !active?.catalog?.models.some(entry => entry.model === pinned));
  const label = providerPresentation(provider).label;
  const notice = session.request ? null : <>
    {patch.error && <Banner status="error" title={patch.error} onDismiss={patch.clearError} />}
    {loading && <Banner status="info" title={`Checking ${pinned} for ${label}…`} />}
    {missing && <Banner status="warning"
      title={verified ? `${pinned} is unavailable for ${label}.` : `Could not verify ${pinned} for ${label}.`}
      description={refresh.error ?? 'Choose another model or follow the launch default for this Track.'}
      endContent={<>
        <Button label="Recheck" size="sm" busy={refresh.rechecking} onClick={refresh.recheck}>Recheck</Button>
        {!settings.isError && <Button label="Remove default" size="sm" variant="ghost" busy={patch.saving}
          onClick={() => save(provider, null)}>Remove default</Button>}
      </>} />}
    {settings.isPending && selection.model === null &&
      <Banner status="info" title="Loading defaults. The launch model is unknown." />}
    {settings.isError && <Banner status="warning" role="status"
      title={selection.model === null ? 'Could not verify the launch default. Choose a model or retry.' : 'Could not refresh planner defaults.'}
      endContent={<Button label="Retry" size="sm" onClick={() => { void settings.refetch(); }}>Retry</Button>} />}
    {saved?.targetId === targetId && saved.rev === settings.data?.rev && defaults && !settings.isError &&
      <Banner title={saved.message} onDismiss={() => setSaved(null)}
        endContent={<Button label="Undo" size="sm" busy={patch.saving}
          onClick={() => patch.save(defaults.change(saved.provider, saved.previous), () => setSaved(null))}>Undo</Button>} />}
  </>;
  return { provider, providers, groups, selection, notice, blocked: loading || missing };
}
