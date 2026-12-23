import { Button, IconButton } from '../../ui/button/public.tsx';
import { EllipsizedText } from '../../ui/typography/public.tsx';
import { Tooltip } from '../../ui/tooltip/public.tsx';

import type { SettingsSnapshotDto } from '../../../../core/api/generated/wire.ts';
import { Selector } from '../../ui/select/public.tsx';
import type { ExecutionTargetDto } from '../../../../core/domain/area.ts';
import { launchCatalog, plannerModels } from '../../../../core/domain/planner-models.ts';
import type { AgentProvider, PlannerModel } from '../../../../core/api/schemas.ts';
import {
  unavailableCreationNote, type ProviderAvailability, type ManagedProviderAvailability, type AuthenticationRetryResponse,
} from '../../../../core/domain/agent-providers.ts';
import { providerPresentation } from '../../../../core/domain/provider-presentation.ts';
import { ErrorBox } from '../../ui/error-box/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { bindSettingsSection, SettingFieldsList } from './fields.tsx';
import { SettingRow, SettingsList, SettingsPane, SettingsSection, SettingStatus } from './pane.tsx';
import styles from './settings.module.css';

export type PlannersPaneProps = Readonly<{
  settings?: PlannerDefaultsProps;
  target?: Readonly<{ id: string; options: readonly ExecutionTargetDto[]; onChange: (id: string) => void }>;
  /** `undefined` means "still checking" — never render a guessed status. */
  providers: readonly PlannerProvider[] | undefined;
  loadError: string | null;
  onRetryLoad: () => void;
  /** Run every check again now (`refresh=true`). */
  onRecheck: () => void;
  rechecking: boolean;
  /** Why the last Recheck failed; the previous answer stays on screen. */
  recheckError: string | null;
  /** An app-injected capability; the pane never infers a provider's recovery policy. */
  authenticationRecovery: Readonly<{
    provider: AgentProvider;
    pending: boolean;
    error: string | null;
    notices: AuthenticationRetryResponse['recovery_notices'];
    onRetry: (revision: string) => void;
    onOpenConversation: (notice: AuthenticationRetryResponse['recovery_notices'][number]) => void;
  }> | null;
}>;

type PlannerDefaultsProps = Readonly<{
  snapshot: SettingsSnapshotDto | undefined;
  loadError: string | null;
  saveError: string | null;
  saving: boolean;
  onChange: (key: string, value: string | number | PlannerModel[]) => void;
  onRetry: () => void;
}>;

function PlannerDefaults({ snapshot, loadError, saveError, saving, onChange, onRetry }: PlannerDefaultsProps) {
  const fields = snapshot === undefined ? [] : bindSettingsSection(snapshot, 'planners', onChange);
  if (snapshot !== undefined && fields.length === 0 && loadError === null) return null;

  return (
    <SettingsSection title="Defaults" busy={saving}>
      {loadError !== null ? <ErrorBox message={loadError} actionLabel="Retry defaults" onRetry={onRetry} />
        : snapshot === undefined ? <p className={styles.lede}>Loading planner defaults…</p>
          : <SettingFieldsList fields={fields} disabled={saving} />}
      {loadError === null && saveError !== null && <p className={styles.error} role="alert">{saveError}</p>}
    </SettingsSection>
  );
}

/** Availability and the one required capability consumed by Settings. */
type PlannerProvider = Readonly<{
  availability: ProviderAvailability;
  catalog?: ManagedProviderAvailability['catalog'];
  accepts_unavailable_blank_track: ManagedProviderAvailability['accepts_unavailable_blank_track'];
}>;

const STATUS_META: Readonly<Record<ProviderAvailability['status'], Readonly<{
  label: string; variant: 'success' | 'warning' | 'neutral';
}>>> = Object.freeze({
  ready: Object.freeze({ label: 'Ready', variant: 'success' }),
  unavailable: Object.freeze({ label: 'Unavailable', variant: 'warning' }),
  not_configured: Object.freeze({ label: 'Not configured', variant: 'neutral' }),
});

/** The server's reason and its blank-creation advice; `null` when ready with nothing extra to say. */
function describe({ availability: entry, accepts_unavailable_blank_track }: PlannerProvider): string | null {
  if (entry.authentication_notice !== null) return entry.authentication_notice.text;
  if (entry.reason === null) return null;
  return entry.status === 'unavailable' && accepts_unavailable_blank_track
    ? `${entry.reason}${/[.!?]$/.test(entry.reason) ? ' ' : ' — '}${unavailableCreationNote(providerPresentation(entry.provider).label)}`
    : entry.reason;
}

/** The oldest answer on screen: what "last checked" can honestly claim for the whole list. */
function oldestCheck(providers: readonly ProviderAvailability[]): number | null {
  return providers.reduce<number | null>(
    (oldest, entry) => oldest === null || entry.checked_at_ms < oldest ? entry.checked_at_ms : oldest, null);
}

function modelControl(entry: ProviderAvailability, catalog: PlannerProvider['catalog'],
  settings: PlannerDefaultsProps | undefined, defaults: ReturnType<typeof plannerModels>) {
  if (!settings || !defaults) return null;
  const saved = defaults.get(entry.provider);
  const launch = launchCatalog(settings.snapshot, entry.provider, catalog ?? null);
  const models = entry.status === 'ready' && launch?.source === 'live' ? launch.models : [];
  if (!models.length && saved === null) return null;

  const { label } = providerPresentation(entry.provider);
  const follow = launch?.default_source === 'host' ? `Host default · ${launch.default.model}` : `Follow ${label}`;
  const options = [{ value: '', label: follow }];
  for (const model of models) {
    const duplicate = models.some(other => other.display_name === model.display_name && other.model !== model.model);
    options.push({ value: model.model, label: duplicate ? `${model.display_name} · ${model.model}` : model.display_name });
  }
  if (saved && !models.some(model => model.model === saved))
    options.push({ value: saved, label: `${saved} · ${models.length ? 'Unavailable' : 'Unverified'}` });

  return <span className={styles.selectorSlot}>
    <Selector label={`${label} default model`} width="100%" value={saved ?? ''} options={options}
      isDisabled={settings.saving || settings.loadError !== null}
      onChange={value => {
        if ((value || null) === saved) return;
        const change = defaults.change(entry.provider, value || null);
        settings.onChange(change.key, change.value);
      }} />
  </span>;
}

export function PlannersPane({
  settings, target, providers, loadError, onRetryLoad, onRecheck, rechecking, recheckError, authenticationRecovery,
}: PlannersPaneProps) {
  const defaults = plannerModels(settings?.snapshot, target?.id ?? 'local');
  const chooseTarget = defaults && target && target.options.length > 1;
  const checkedAt = providers === undefined ? null : oldestCheck(providers.map(({ availability }) => availability));
  return (
    <SettingsPane category="planners">
      {settings !== undefined && <PlannerDefaults {...settings} />}
      <SettingsSection title="Providers" busy={rechecking}
        headingAction={providers !== undefined && <Tooltip content="Recheck planners" placement="above">
          <IconButton className={styles.recheckButton} label="Recheck planners" variant="ghost" size="sm"
            busy={rechecking} icon={<Icon name="refresh" size="sm" />} onClick={onRecheck} />
        </Tooltip>}
        meta={checkedAt !== null && <span className={styles.checkTime}>
          Last checked at {new Date(checkedAt).toLocaleTimeString()}
        </span>}>
        {loadError !== null && <ErrorBox message={loadError} onRetry={onRetryLoad} />}
        {providers === undefined && loadError === null && <p className={styles.lede}>Checking providers…</p>}
        {defaults && !chooseTarget && providers && providers.length > 0 &&
          <p className={styles.lede}>Choose a default model for each provider on new Tracks.</p>}
        {(chooseTarget || (providers && providers.length > 0)) && <SettingsList>
          {chooseTarget && (
            <SettingRow title="New Track models" description="Choose an execution target to edit its defaults."
              control={<span className={styles.selectorSlot}>
                <Selector label="Execution target" width="100%" value={target.id} onChange={target.onChange}
                  options={target.options.map(option => ({ value: option.id, label: option.label }))} />
              </span>} />
          )}
          {providers?.map(({ availability: entry, accepts_unavailable_blank_track, catalog }) => {
            const notice = entry.authentication_notice;
            const detail = describe({ availability: entry, accepts_unavailable_blank_track });
            const recovery = authenticationRecovery?.provider === entry.provider && notice?.kind === 'sign_in_required'
              ? <Button label="Retry queued messages after server sign-in" variant="secondary" size="sm"
                busy={authenticationRecovery.pending} onClick={() => authenticationRecovery.onRetry(notice.revision)}>
                Retry after server sign-in
              </Button>
              : null;
            const { label, icon } = providerPresentation(entry.provider);
            const control = recovery ?? modelControl(entry, catalog, settings, defaults);
            const auth = entry.authentication_method === null ? null : `Authentication: ${entry.authentication_method}`;
            const description = [detail, entry.version, auth].filter(Boolean).join(' · ');
            return (
              <SettingRow
                key={entry.provider}
                title={<span className={styles.providerHeadline}>
                  <span className={styles.providerName}>{label}</span>
                  <SettingStatus {...STATUS_META[entry.status]} />
                </span>}
                description={description === '' ? undefined : <EllipsizedText
                  className={detail === null ? styles.machineValue : undefined} tabIndex={0}>{description}</EllipsizedText>}
                startContent={<span className={styles.providerIcon}><Icon name={icon ?? 'agent'} /></span>}
                stackControlOnMobile={control !== null}
                control={control}
              />
            );
          })}
        </SettingsList>}
      </SettingsSection>
      {authenticationRecovery?.error !== null && authenticationRecovery?.error !== undefined
        && <p className={styles.error} role="alert">{authenticationRecovery.error}</p>}
      {authenticationRecovery?.notices.map((notice) => <ErrorBox key={notice.card_id}
        message={`${notice.title}: ${notice.text}`} actionLabel="Open conversation"
        onRetry={() => authenticationRecovery.onOpenConversation(notice)} />)}
      {recheckError !== null && <p className={styles.error} role="alert">{recheckError}</p>}
    </SettingsPane>
  );
}
