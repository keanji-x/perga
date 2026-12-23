// One Settings visit: a desktop dialog or a mobile route page, mounted above the
// shell's persistent route stage so section routes keep one surface. The URL selects the section.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, type RouterHistory } from '@tanstack/react-router';
import { useEffect } from 'react';

import type { SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { probeFailureText, readErrorText } from '../../../../core/domain/read-failure.ts';
import { applySystemReleaseOperation, checkSystemReleaseOperation, readUpdateFailure, systemInfoOperation, type UpdateFailure } from '../../../../core/domain/system-upgrade.ts';
import { OwnerSetupForm } from '../../features/auth/login-page/setup.tsx';
import { AccountPane } from '../../features/settings/account.tsx';
import { SETTINGS_SECTIONS, settingsSection, type SettingsSection } from '../../features/settings/navigation.tsx';
import { PlannersPane } from '../../features/settings/planners.tsx';
import {
  AboutPane, AppearancePane,
  SettingsSurface, ShortcutsPane,
  type QueuedUpdate,
  type ThemeMode as SettingsThemeMode,
} from '../../features/settings/public.tsx';
import { Dialog } from '../../ui/dialog/public.tsx';
import { MobileHeader } from '../../ui/mobile-header/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import { agentProvidersQueryOptions,useAgentProvidersRecheck } from '../providers/agent-providers.ts';
import { appSettingsQueryOptions, usePatchAppSettings } from '../providers/app-settings.ts';
import type { Area } from '../../../../core/domain/area.ts';
import { executionTargetsQueryOptions } from '../providers/execution-target-queries.ts';
import { managedProvidersQueryOptions } from '../providers/managed-providers.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { runOperation } from '../providers/query-operation.ts';
import { useConnectionStatus, useSystemUpgradeStore } from '../providers/connection-status.tsx';
import { useSystemUpgrade } from '../providers/system-upgrade.tsx';
import { useCurrentUser } from '../auth/current-user.tsx';
import { setupOwnerWithTransport } from '../auth/login.ts';
import { mobileBackLabel } from '../router/mobile-back.ts';
import { useAppBack,useCurrentPath,useGo,type NavTarget } from '../router/navigation.ts';
import { useShortcutSettings } from '../shortcuts/public.ts';
import { useTheme } from '../theme/public.tsx';
import styles from './settings-page.module.css';

/** Which pane the path asks for, or `null` when the reader is not in Settings. */
export function settingsSectionForPath(path: string): SettingsSection | null {
  if (path === '/settings') return 'appearance';
  return SETTINGS_SECTIONS.find((entry) => path === `/settings/${entry.id}`)?.id ?? null;
}

/** Desktop Appearance uses the Settings root; every mobile category has a URL. */
function targetForSection(section: SettingsSection, compact: boolean,): NavTarget {
  const defaultSection: SettingsSection = 'appearance';
  return { name: section === defaultSection && !compact ? 'settings' : `settings-${section}` };
}

export type SettingsOverlayProps = Readonly<{
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  onOwnerSetupComplete?: (() => void) | undefined;
}>;

/** One Dialog body for a visit; compact presentation uses a full-page surface.
 * React retains the same pane host across responsive changes. */
export function SettingsOverlay({ transport, unauthorized, onOwnerSetupComplete, areas }: SettingsOverlayProps & { areas: readonly Area[] }) {
  const go = useGo();
  const router = useRouter();
  const path = useCurrentPath();
  const section = settingsSectionForPath(path);
  const compact = useCompactViewport();
  const mobileIndex = compact && path === '/settings';
  const history = router.history as RouterHistory;
  const { previousEntry, goBack, stepsBackOutOf } = useAppBack();
  const fallback: NavTarget = mobileIndex ? { name: 'today' } : { name: 'settings' };
  const mobileBack = () => goBack(fallback);
  const leaveSettings = () => {
    if (compact) {
      mobileBack();
      return;
    }
    const distance = stepsBackOutOf?.((entry) => settingsSectionForPath(entry.pathname) !== null) ?? 0;
    if (distance > 0) history.go(-distance);
    else go({ name: 'today' }, { replace: true });
  };
  if (section === null) return null;
  return <Dialog purpose="form" origin={{ kind: 'surface-center' }} open onClose={leaveSettings}
    title="Settings" wide="medium" placement="center" flush fullscreen={compact} hideTitleRow>
    <section className={compact ? styles.page : styles.desktopFrame} data-nc-settings-page={compact ? '' : undefined} aria-label="Settings">
      <div hidden={!compact}>
        <MobileHeader title={mobileIndex ? 'Settings' : settingsSection(section).label} level={1}
          backLabel={mobileBackLabel(previousEntry, mobileIndex ? 'Focus' : 'Settings', areas)} onBack={mobileBack} />
      </div>
      <div className={compact ? styles.content : styles.desktopContent}>
        <SettingsSurface section={section}
          presentation={!compact ? 'desktop' : mobileIndex ? 'mobile-index' : 'mobile-detail'}
          onClose={leaveSettings}
          onSelectSection={(next) => go(targetForSection(next, compact))}>
          <SectionPane section={section} transport={transport} unauthorized={unauthorized} onOwnerSetupComplete={onOwnerSetupComplete} />
        </SettingsSurface>
      </div>
    </section>
  </Dialog>;
}

/** One switch, so a new section cannot forget to be rendered. */
function SectionPane({ section, transport, unauthorized, onOwnerSetupComplete }: SettingsOverlayProps & {
  section: SettingsSection;
}) {
  switch (section) {
    case 'appearance': return <AppearancePaneHost />;
    case 'shortcuts': return <ShortcutsPaneHost />;
    case 'planners': return <PergaPlannersPaneHost transport={transport} unauthorized={unauthorized} />;
    case 'account': return <AccountPaneHost transport={transport} onComplete={onOwnerSetupComplete} />;
    case 'about': return <AboutPaneHost transport={transport} unauthorized={unauthorized} />;
  }
}

function AccountPaneHost({ transport, onComplete }: Readonly<{
  transport: ApiTransportPort;
  onComplete: (() => void) | undefined;
}>) {
  const user = useCurrentUser();
  if (user === null) return null;
  return <AccountPane user={user} setup={user.mode === 'local' && onComplete !== undefined &&
    <OwnerSetupForm submitLabel="Enable password protection"
      setup={(username, password, signal) => setupOwnerWithTransport(transport, username, password, signal)}
      onComplete={onComplete} onConfigured={onComplete} />} />;
}

function AboutPaneHost({ transport, unauthorized }: SettingsOverlayProps) {
  const queryClient = useQueryClient();
  const system = useSystemUpgrade();
  const store = useSystemUpgradeStore();
  const connected = useConnectionStatus()?.connected ?? true;
  const [pending, setPending] = useState<'check' | 'apply' | null>(null);
  const [result, setResult] = useState<SystemReleaseCheckResponse | null>(null);
  const [queued, setQueued] = useState<QueuedUpdate | null>(null);
  const [applyFailure, setApplyFailure] = useState<UpdateFailure | null>(null);
  const uncertain = applyFailure === 'unknown';
  const [error, setError] = useState<string | null>(null);

  const receipt = system?.receipt;
  const progress = system?.info?.upgradeProgress;
  const installed = system?.info?.releaseId;
  const draining = system?.draining;
  useEffect(() => {
    if (uncertain && (progress || draining || (installed && installed === result?.latestTag))) {
      setApplyFailure(null);
      setError(null);
    }
    if (queued && receipt?.jobId === queued.jobId) {
      setQueued(null);
      if (receipt.status === 'succeeded') setResult(null);
    } else if (!progress && !draining && result?.updateAvailable && installed === result.latestTag) {
      // A different tab or the CLI may have installed this release.
      setResult(null);
      setQueued(null);
    } else if (queued && !queued.started && (draining || (progress?.jobId === queued.jobId && progress.phase !== 'queued'))) {
      setQueued({ ...queued, started: true });
    }
  }, [queued, receipt, progress, draining, installed, result, uncertain, setQueued, setResult, setApplyFailure, setError]);

  async function check() {
    setPending('check');
    setError(null);
    try {
      if (uncertain) {
        const revision = store?.revision();
        const info = await runOperation(transport, { ...systemInfoOperation(), timeoutMs: 10_000 }, unauthorized);
        store?.acceptInfo(info, revision);
        // A quiet instance or an older receipt does not resolve a lost acknowledgement.
        if (!info.upgradeProgress && !info.draining && info.releaseId !== result?.latestTag)
          setError('No active update is visible. Check again later or ask your administrator to check the deployment.');
        return;
      }
      setResult(await runOperation(transport, checkSystemReleaseOperation(), unauthorized));
      setApplyFailure(null);
    } catch (failure) {
      setError(uncertain ? 'Could not check update status. Ask your administrator to check the deployment.' : probeFailureText(failure, {
        answered: 'Could not check GitHub Releases.', unfinished: 'Could not complete the release check.',
      }));
    } finally {
      setPending(null);
    }
  }

  async function apply(tag: string, restartTermBridge: boolean) {
    setPending('apply');
    setApplyFailure(null);
    setError(null);
    try {
      const { jobId } = await runOperation(transport, applySystemReleaseOperation({ tag, restartTermBridge }), unauthorized);
      setQueued({ jobId, tag, started: false });
    } catch (failure) {
      const outcome = readUpdateFailure(failure);
      setApplyFailure(outcome.is);
      setError(outcome.is === 'stale' ? null : outcome.text);
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.systemInfo() });
      setPending(null);
    }
  }

  return <AboutPane system={system} updates={{
    checking: pending === 'check', applying: pending === 'apply', result, queued, error, connected, applyFailure,
    onCheck: () => { void check(); },
    onApply: (tag, restartTermBridge) => { void apply(tag, restartTermBridge); },
    onRefresh: () => window.location.reload(),
  }} />;
}

function PergaPlannersPaneHost({ transport, unauthorized }: SettingsOverlayProps) {
  const settings = useQuery(appSettingsQueryOptions(transport, unauthorized));
  const patchSettings = usePatchAppSettings(transport, unauthorized);
  const [targetId, setTargetId] = useState('local');
  const targets = useQuery(executionTargetsQueryOptions(transport, unauthorized));
  const providers = useQuery(managedProvidersQueryOptions(transport, unauthorized, targetId));
  const availability = useQuery(agentProvidersQueryOptions(transport, unauthorized, targetId));
  const missing = availability.data?.find((entry) => providers.data !== undefined
    && !providers.data.some(({ availability: managed }) => managed.provider === entry.provider));
  const joined = availability.data === undefined || providers.data === undefined || missing !== undefined
    ? undefined : availability.data.map((entry) => {
      const managed = providers.data.find(candidate => candidate.availability.provider === entry.provider)!;
      return { availability: entry, catalog: managed.catalog, accepts_unavailable_blank_track: managed.accepts_unavailable_blank_track };
    });
  const loadError = availability.error ?? providers.error;
  const recheck = useAgentProvidersRecheck(transport, unauthorized, targetId);
  return (
    <PlannersPane
      target={{ id: targetId, options: targets.data ?? [], onChange: setTargetId }}
      settings={{
        snapshot: settings.data,
        loadError: settings.isError ? readErrorText(settings.error, 'Could not load planner defaults.') : null,
        saveError: patchSettings.error,
        saving: patchSettings.saving,
        onRetry: () => { void settings.refetch(); },
        onChange: (key, value) => {
          if (settings.data !== undefined && !settings.isError)
            patchSettings.save({ expectedRev: settings.data.rev, key, value });
        },
      }}
      authenticationRecovery={null}
      providers={joined}
      loadError={loadError !== null ? readErrorText(loadError, 'Planners are unavailable.')
        : missing === undefined ? null : `Planner capabilities are unavailable for ${missing.provider}.`}
      onRetryLoad={() => { void availability.refetch(); void providers.refetch(); }}
      onRecheck={recheck.recheck}
      rechecking={recheck.rechecking}
      recheckError={recheck.error}
    />
  );
}

function AppearancePaneHost() {
  const theme = useTheme();
  return (
    <AppearancePane
      // Check the app theme mode against the Settings field's declared options.
      themeMode={theme.mode satisfies SettingsThemeMode}
      onThemeModeChange={(mode) => theme.setMode(mode)}
    />
  );
}

function ShortcutsPaneHost() {
  const { store, snapshot, platform } = useShortcutSettings();
  return <ShortcutsPane entries={snapshot.entries} hasCustomizations={snapshot.hasCustomizations} platform={platform} actions={store} />;
}
