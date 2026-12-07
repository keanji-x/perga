import { VisuallyHidden } from '../../ui/visually-hidden/public.tsx';
import { MetadataList, MetadataListItem } from '../../ui/list/public.tsx';
import { Button, ButtonLink, IconButton } from '../../ui/button/public.tsx';
import { useEffect, type ReactNode } from 'react';

import type { SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import { upgradeReceiptSummary, type SystemUpgradeState } from '../../../../core/domain/system-upgrade.ts';
import { ActivityIndicator } from '../../ui/activity-indicator/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { writeClipboardText as copyText } from '../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../ui/state/public.ts';
import { bindSettingField, SettingFieldsList, type SegmentedSettingField } from './fields.tsx';
import {
  SETTINGS_SECTIONS, SettingsIndex, type SettingsPresentation, type SettingsSection as SectionId, type SettingsSectionEntry,
} from './navigation.tsx';
import { SettingRow, SettingsList, SettingsPane, SettingsSection, SettingStatus } from './pane.tsx';
import styles from './settings.module.css';

export { ShortcutsPane, type ShortcutSettingsActions, type ShortcutsPaneProps } from './shortcuts.tsx';

export type SettingsSurfaceProps = Readonly<{
  presentation: SettingsPresentation;
  section: SectionId;
  sections?: readonly SettingsSectionEntry[];
  onSelectSection: (section: SectionId) => void;
  onClose?: () => void;
  children: ReactNode;
}>;

/** The two-column frame every Settings route renders inside. `aria-current="page"` is stamped on top of `isSelected`: the current route is a fact a screen reader has to be told. */
export function SettingsSurface({ presentation, section, sections = SETTINGS_SECTIONS, onSelectSection, onClose, children }: SettingsSurfaceProps) {
  return (
    <div className={`${styles.surface} ${presentation === 'desktop' ? '' : styles.mobileSurface} ${presentation === 'mobile-detail' ? styles.mobileDetail : ''}`}>
      {presentation === 'mobile-index' && <SettingsIndex sections={sections} onSelectSection={onSelectSection} />}
      {presentation === 'desktop' && <nav aria-label="Settings sections" className={styles.sectionNav}>
        <ul className={styles.sectionList}>
          {sections.map((entry) => <li key={entry.id}>
            <button type="button" className={styles.sectionLink} data-nc-role="row"
              aria-current={entry.id === section ? 'page' : undefined} onClick={() => onSelectSection(entry.id)}>
              <Icon name={entry.icon} size="sm" />
              {entry.label}
            </button>
          </li>)}
        </ul>
      </nav>}
      {presentation === 'desktop' && onClose !== undefined && (
        <IconButton className={styles.close} icon={<Icon name="close" size="sm" />}
          label="Close" variant="ghost" size="sm" onClick={onClose} />
      )}
      <div className={styles.pane} hidden={presentation === 'mobile-index'}>
        {children}
      </div>
    </div>
  );
}

const THEME_FIELD = Object.freeze({
  id: 'theme',
  label: 'Theme',
  description: "System follows your operating system's appearance.",
  control: 'segmented',
  options: Object.freeze([
    Object.freeze({ value: 'light', label: 'Light', icon: 'sun' }),
    Object.freeze({ value: 'dark', label: 'Dark', icon: 'moon' }),
    Object.freeze({ value: 'system', label: 'System', icon: 'monitor' }),
  ] as const),
} as const satisfies SegmentedSettingField);

export type ThemeMode = (typeof THEME_FIELD.options)[number]['value'];

export function AppearancePane({ themeMode, onThemeModeChange }: Readonly<{
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
}>) {
  return (
    <SettingsPane category="appearance">
      <SettingsSection title="Display">
        <SettingFieldsList fields={[bindSettingField(THEME_FIELD, { value: themeMode, onChange: onThemeModeChange })]} />
      </SettingsSection>
    </SettingsPane>
  );
}

type ReleaseUpdates = Readonly<{
  checking: boolean;
  applying: boolean;
  result: SystemReleaseCheckResponse | null;
  queued: Readonly<{ jobId: string; tag: string }> | null;
  error: string | null;
  onCheck: () => void;
  onApply: (tag: string, restartTermBridge: boolean) => void;
}>;

function updateImpact({ restartHost, restartTermBridge }: SystemReleaseCheckResponse): string {
  if (restartTermBridge === true) return 'The Host and terminal bridge will restart.';
  if (restartTermBridge === null) return 'The Host and terminal bridge may restart.';
  if (restartHost === true) return 'The Host will restart.';
  return 'Hot reload without restarting the Host.';
}

function ReleaseUpdatesSection({ updates, draining }: Readonly<{ updates: ReleaseUpdates; draining: boolean }>) {
  const { result, checking, applying, queued, error, onCheck, onApply } = updates;
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const available = result?.updateAvailable ? result : null;
  const applicable = available?.canApply ? available : null;
  const confirming = applicable !== null && confirmTag === applicable.latestTag;
  const blocked = draining || applying;
  const busy = queued === null && (checking || applying);
  const checkLabel = result === null ? 'Check for updates' : 'Check again';
  const notes = result?.body?.trim();

  let status = 'Checks GitHub Releases only when you click.';
  if (queued !== null) status = `Update to ${queued.tag} queued. Follow progress in the upgrade banner.`;
  else if (checking) status = 'Checking for updates…';
  else if (applying) status = available !== null ? `Starting update to ${available.latestTag}…` : 'Starting update…';
  else if (confirming) status = applicable.restartTermBridge === true
    ? `${applicable.latestTag} restarts the terminal bridge. Open terminal sessions will disconnect.`
    : `${applicable.latestTag} may restart the terminal bridge. Open terminal sessions will disconnect if it restarts.`;
  else if (available !== null) status = `${available.latestTag} is available. ${available.canApply
    ? updateImpact(available) : available.cannotApplyReason ?? 'In-app updates are unavailable for this release.'}`;
  else if (result !== null) status = `Up to date (${result.latestTag}).`;

  const controls = queued === null ? <span className={styles.updateControls}>
    {confirming ? <>
      <Button label="Confirm update" variant="primary" size="sm" isDisabled={blocked}
        onClick={() => {
          setConfirmTag(null);
          onApply(applicable.latestTag, true);
        }} />
      <Button label="Cancel" variant="secondary" size="sm" onClick={() => setConfirmTag(null)} />
    </> : <>
      <Button label={checkLabel} variant="secondary" size="sm" busy={checking} isDisabled={blocked} onClick={onCheck} />
      {applicable !== null && <Button label="Pull & update" variant="primary" size="sm"
        isDisabled={blocked || checking} busy={applying} onClick={() => {
          if (applicable.restartTermBridge === false) onApply(applicable.latestTag, false);
          else setConfirmTag(applicable.latestTag);
        }} />}
      {result !== null && !result.canApply && result.htmlUrl.startsWith('https://') &&
        <ButtonLink variant="ghost" size="sm" href={result.htmlUrl} target="_blank" rel="noopener noreferrer">View on GitHub</ButtonLink>}
    </>}
  </span> : null;

  return (
    <SettingsSection title="Updates">
      <SettingsList>
        <SettingRow title="Release updates" description={<span className={styles.releaseStatus} role="status">
          {busy && <ActivityIndicator state="working" />}
          <span>{status}</span>
        </span>}
          control={controls} />
      </SettingsList>
      {error !== null && <p className={styles.error} role="alert">{error}</p>}
      {notes && <details key={result?.latestTag} className={styles.releaseNotes}>
        <summary>Release notes</summary>
        <div>{notes}</div>
      </details>}
    </SettingsSection>
  );
}

// Product releases use the v-prefixed SemVer tags produced by tools/release.sh.
const releaseTag = /^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?$/;

export function AboutPane({ system, systemInfoLoading = false, updates }: Readonly<{
  system?: SystemUpgradeState | null;
  systemInfoLoading?: boolean;
  updates?: ReleaseUpdates;
}> = {}) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyStatus !== 'copied') return;
    const timer = window.setTimeout(() => setCopyStatus('idle'), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus, setCopyStatus]);

  const info = system?.info;
  const releaseId = info?.releaseId ?? '';
  const version = releaseTag.test(releaseId) ? releaseId : null;
  const missingValue = systemInfoLoading && !info ? 'Loading…' : 'Unavailable';
  const build = [
    ['Version', version ?? missingValue],
    ['Web build mode', import.meta.env.MODE],
    ['Loaded Web commit', __NC_WEB_COMMIT__ ?? 'Unavailable'],
    ...(info ? [
      ['Served Web build ID', info.webBuildId],
      ['Host build ID', info.hostBuildId],
      ['Terminal bridge build ID', info.bridgeBuildId],
    ] : []),
  ];
  const runtime: readonly (readonly [label: string, value: string, variant?: 'warning' | 'success'])[] = system ? [
    ['Schema version', info ? String(info.schemaVersion) : missingValue],
    ['Status', system.draining ? 'Draining' : 'Active', system.draining ? 'warning' : 'success'],
    ['Active dispatches', String(system.activeDispatches)],
    ...(system.receipt ? [['Latest upgrade receipt', upgradeReceiptSummary(system.receipt)] as const] : []),
  ] : [];

  async function copyDiagnostics() {
    setCopyStatus('copying');
    const diagnostics = [
      ...build,
      ...(releaseId && version === null ? [['Release ID', releaseId]] : []),
      ['Web production flag', String(import.meta.env.PROD)],
      ...runtime,
    ];
    const lines = diagnostics.map(([label, value]) => `${label}: ${value}`);
    try {
      await copyText(['Perga', ...lines].join('\n'));
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  }

  const copyLabel = copyStatus === 'copied' ? 'Copied' : 'Copy diagnostics';
  return (
    <SettingsPane category="about">
      <div className={styles.colophon}>
        <span className={styles.brandMark} aria-hidden="true" />
        <span className={styles.brandName}>Perga</span>
        <Button className={styles.copyDiagnostics} label={copyLabel} variant="secondary" size="sm"
          icon={<Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size="sm" />}
          busy={copyStatus === 'copying'} onClick={() => { void copyDiagnostics(); }}>
          {copyLabel}
        </Button>
        <VisuallyHidden role="status">{copyStatus === 'copied' ? 'Diagnostics copied.' : ''}</VisuallyHidden>
      </div>
      {copyStatus === 'failed' && <p className={styles.error} role="alert">Could not copy diagnostics.</p>}
      {updates && <ReleaseUpdatesSection updates={updates} draining={system?.draining ?? false} />}
      <SettingsSection title="Build">
        <MetadataList>
          {build.map(([label, value]) => (
            <MetadataListItem key={label} label={label}><span className={styles.machineValue}>{value}</span></MetadataListItem>
          ))}
        </MetadataList>
      </SettingsSection>
      {system && (
        <SettingsSection title="Runtime">
          <MetadataList>
            {runtime.map(([label, value, variant]) => (
              <MetadataListItem key={label} label={label}>
                {variant !== undefined ? <SettingStatus label={value} variant={variant} />
                  : <span className={styles.machineValue}>{value}</span>}
              </MetadataListItem>
            ))}
          </MetadataList>
        </SettingsSection>
      )}
    </SettingsPane>
  );
}
