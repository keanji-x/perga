import { Button as AstryxButton } from '@astryxdesign/core/Button';
import { Divider as AstryxDivider } from '@astryxdesign/core/Divider';
import { Heading as AstryxHeading } from '@astryxdesign/core/Heading';
import { IconButton as AstryxIconButton } from '@astryxdesign/core/IconButton';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { SideNav as AstryxSideNav, SideNavItem as AstryxSideNavItem } from '@astryxdesign/core/SideNav';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useEffect, type ReactNode } from 'react';

import type { SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import { upgradeReceiptSummary, type SystemUpgradeState } from '../../../../core/domain/system-upgrade.ts';
import { Icon } from '../../ui/icon/public.tsx';
import { writeClipboardText as copyText } from '../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../ui/state/public.ts';
import { bindSettingField, SettingFieldsList, type SegmentedSettingField } from './fields.tsx';
import {
  SETTINGS_SECTIONS, SettingsIndex, type SettingsPresentation, type SettingsSection, type SettingsSectionEntry,
} from './navigation.tsx';
import { SettingsPane, SettingStatus } from './pane.tsx';
import styles from './settings.module.css';

export type SettingsSurfaceProps = Readonly<{
  presentation: SettingsPresentation;
  section: SettingsSection;
  sections?: readonly SettingsSectionEntry[];
  onSelectSection: (section: SettingsSection) => void;
  onClose?: () => void;
  children: ReactNode;
}>;

/** The two-column frame every Settings route renders inside. `aria-current="page"` is stamped on top of `isSelected`: the current route is a fact a screen reader has to be told. */
export function SettingsSurface({ presentation, section, sections = SETTINGS_SECTIONS, onSelectSection, onClose, children }: SettingsSurfaceProps) {
  return (
    <div className={`${styles.surface} ${presentation === 'desktop' ? '' : styles.mobileSurface} ${presentation === 'mobile-detail' ? styles.mobileDetail : ''}`}>
      {presentation === 'mobile-index' && <SettingsIndex sections={sections} onSelectSection={onSelectSection} />}
      {presentation === 'desktop' && <AstryxSideNav aria-label="Settings sections" className={styles.sectionNav}>
        {sections.map((entry) => (
          <AstryxSideNavItem key={entry.id} label={entry.label} icon={<Icon name={entry.icon} size="sm" />}
            isSelected={entry.id === section} aria-current={entry.id === section ? 'page' : undefined}
            onClick={() => onSelectSection(entry.id)} />
        ))}
      </AstryxSideNav>}
      {presentation === 'desktop' && onClose !== undefined && (
        <AstryxIconButton className={styles.close} icon={<Icon name="close" size="sm" />}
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
      <SettingFieldsList fields={[bindSettingField(THEME_FIELD, { value: themeMode, onChange: onThemeModeChange })]} />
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
  const checkLabel = result === null ? 'Check for updates' : 'Check again';
  const notes = result?.body?.trim();

  let status = 'Checks GitHub Releases only when you click.';
  if (queued !== null) status = `Update to ${queued.tag} queued. Follow progress in the upgrade banner.`;
  else if (confirming) status = applicable.restartTermBridge === true
    ? `${applicable.latestTag} restarts the terminal bridge. Open terminal sessions will disconnect.`
    : `${applicable.latestTag} may restart the terminal bridge. Open terminal sessions will disconnect if it restarts.`;
  else if (available !== null) status = `${available.latestTag} is available. ${available.canApply
    ? updateImpact(available) : available.cannotApplyReason ?? 'In-app updates are unavailable for this release.'}`;
  else if (result !== null) status = `Up to date (${result.latestTag}).`;

  return (
    <section className={styles.settingsSection} aria-labelledby="nc-settings-updates">
      <AstryxHeading level={4} className={styles.eyebrow} id="nc-settings-updates">Updates</AstryxHeading>
      <div className={styles.updateRow}>
        <span className={styles.updateDescription} role="status">{status}</span>
        {queued === null && <div className={styles.updateControls}>
          {confirming ? <>
            <AstryxButton label="Confirm update" variant="primary" size="sm" isDisabled={blocked}
              onClick={() => {
                setConfirmTag(null);
                onApply(applicable.latestTag, true);
              }} />
            <AstryxButton label="Cancel" variant="secondary" size="sm" onClick={() => setConfirmTag(null)} />
          </> : <>
            <AstryxButton label={checkLabel} variant="secondary" size="sm" isLoading={checking} isDisabled={blocked} onClick={onCheck} />
            {applicable !== null && <AstryxButton label="Pull & update" variant="primary" size="sm"
              isDisabled={blocked || checking} isLoading={applying} onClick={() => {
                if (applicable.restartTermBridge === false) onApply(applicable.latestTag, false);
                else setConfirmTag(applicable.latestTag);
              }} />}
            {result !== null && !result.canApply && result.htmlUrl.startsWith('https://') &&
              <AstryxButton label="View on GitHub" variant="ghost" size="sm"
                href={result.htmlUrl} target="_blank" rel="noopener noreferrer" />}
          </>}
        </div>}
      </div>
      {error !== null && <p className={styles.error} role="alert">{error}</p>}
      {notes && <details key={result?.latestTag} className={styles.releaseNotes}>
        <summary>Release notes</summary>
        <div>{notes}</div>
      </details>}
    </section>
  );
}

export function AboutPane({ system, updates }: Readonly<{
  system?: SystemUpgradeState | null;
  updates?: ReleaseUpdates;
}> = {}) {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyStatus !== 'copied') return;
    const timer = window.setTimeout(() => setCopyStatus('idle'), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus, setCopyStatus]);

  const build = [
    ['Version', __NC_VERSION__],
    ['Build', __NC_BUILD__],
    ...(system ? [
      ['Release', system.info?.releaseId ?? 'Loading…'],
      ['Web build', system.info?.webBuildId ?? 'Loading…'],
      ['Host build', system.info?.hostBuildId ?? 'Loading…'],
    ] : []),
  ];
  const runtime: readonly (readonly [label: string, value: string, variant?: 'warning' | 'success'])[] = system ? [
    ['Schema version', system.info ? String(system.info.schemaVersion) : 'Loading…'],
    ['Status', system.draining ? 'Draining' : 'Active', system.draining ? 'warning' : 'success'],
    ['Active dispatches', String(system.activeDispatches)],
    ...(system.receipt ? [['Latest upgrade receipt', upgradeReceiptSummary(system.receipt)] as const] : []),
  ] : [];

  async function copyDiagnostics() {
    setCopyStatus('copying');
    const lines = [...build, ...runtime].map(([label, value]) => `${label}: ${value}`);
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
        <div className={styles.brandIdentity}>
          <span className={styles.brandName}>Perga</span>
          <span className={styles.brandVersion}>{__NC_VERSION__}</span>
        </div>
        <AstryxButton className={styles.copyDiagnostics} label={copyLabel} variant="secondary" size="sm"
          icon={<Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size="sm" />}
          isLoading={copyStatus === 'copying'} onClick={() => { void copyDiagnostics(); }}>
          {copyLabel}
        </AstryxButton>
        <VisuallyHidden role="status">{copyStatus === 'copied' ? 'Diagnostics copied.' : ''}</VisuallyHidden>
      </div>
      {copyStatus === 'failed' && <p className={styles.error} role="alert">Could not copy diagnostics.</p>}
      <AstryxDivider />
      {updates && <ReleaseUpdatesSection updates={updates} draining={system?.draining ?? false} />}
      <MetadataList columns="single" className={styles.metadata}
        title={<AstryxHeading level={4} className={styles.eyebrow}>Build</AstryxHeading>}>
        {build.map(([label, value]) => <MetadataListItem key={label} label={label}>{value}</MetadataListItem>)}
      </MetadataList>
      {system && (
        <MetadataList columns="single" className={styles.metadata}
          title={<AstryxHeading level={4} className={styles.eyebrow}>Runtime</AstryxHeading>}>
          {runtime.map(([label, value, variant]) => (
            <MetadataListItem key={label} label={label}>
              {variant !== undefined ? <SettingStatus label={value} variant={variant} /> : value}
            </MetadataListItem>
          ))}
        </MetadataList>
      )}
    </SettingsPane>
  );
}
