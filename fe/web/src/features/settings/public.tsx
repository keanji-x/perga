import { VisuallyHidden } from '../../ui/visually-hidden/public.tsx';
import { MetadataList, MetadataListItem } from '../../ui/list/public.tsx';
import { Button, ButtonLink, IconButton } from '../../ui/button/public.tsx';
import { useEffect, useMemo, type ReactNode } from 'react';

import type { SystemReleaseCheckResponse } from '../../../../core/api/perga-v1.ts';
import { upgradePhaseLabel, upgradeReceiptSummary, type SystemUpgradeState, type UpdateFailure } from '../../../../core/domain/system-upgrade.ts';
import { parse, sanitizeAstPolicy, type SafeBlock } from '../../../../core/markdown/public.ts';
import { ActivityIndicator } from '../../ui/activity-indicator/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { MarkdownBlocks } from '../../ui/markdown/public.tsx';
import { writeClipboardText as copyText } from '../../ui/operation-feedback/clipboard.ts';
import { Prose, proseClasses } from '../../ui/prose/public.tsx';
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

export type QueuedUpdate = Readonly<{ jobId: string; tag: string; started: boolean }>;

type ReleaseUpdates = Readonly<{
  applyFailure?: UpdateFailure | null;
  checking: boolean;
  applying: boolean;
  result: SystemReleaseCheckResponse | null;
  queued: QueuedUpdate | null;
  error: string | null;
  connected: boolean;
  onCheck: () => void;
  onApply: (tag: string, restartTermBridge: boolean) => void;
  onRefresh: () => void;
}>;

function updateImpact({ restartHost, restartTermBridge }: SystemReleaseCheckResponse): string {
  if (restartTermBridge === true) return 'Perga will restart and disconnect open terminals.';
  if (restartTermBridge === null) return 'Perga may restart and disconnect open terminals.';
  if (restartHost === true) return 'The Host will restart.';
  return 'Hot reload without restarting the Host.';
}

function minHeadingDepth(blocks: readonly SafeBlock[]): number {
  let min = 6;
  for (const block of blocks) {
    if (block.type === 'heading') min = Math.min(min, block.depth);
    else if (block.type === 'blockquote') min = Math.min(min, minHeadingDepth(block.children));
    else if (block.type === 'list') {
      for (const item of block.children) min = Math.min(min, minHeadingDepth(item.children));
    }
  }
  return min;
}

function ReleaseNotesBody({ text }: Readonly<{ text: string }>) {
  const prepared = useMemo(() => {
    const parsed = parse(text);
    if (parsed.status === 'failed') return null;
    const ast = sanitizeAstPolicy(parsed.value, { rawHtml: 'literal' });
    return { ast, minDepth: minHeadingDepth(ast.children) };
  }, [text]);
  if (prepared === null) {
    return <Prose density="compact"><pre className={proseClasses.raw}>{text}</pre></Prose>;
  }
  const { ast, minDepth } = prepared;
  return (
    <Prose density="compact">
      <MarkdownBlocks
        blocks={ast.children}
        presentation={{
          classes: proseClasses,
          codePreviews: false,
          heading: (depth, _offset, children) => depth === minDepth
            ? <h5 className={proseClasses.section}>{children}</h5>
            : <h6 className={proseClasses.minor}>{children}</h6>,
          link: (href, _label, children) => /^https?:\/\//i.test(href)
            ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
            : children,
        }}
      />
    </Prose>
  );
}

function ReleaseUpdatesSection({ updates, system }: Readonly<{ updates: ReleaseUpdates; system?: SystemUpgradeState | null }>) {
  const { result, checking, applying, queued, error, connected, onCheck, onApply, onRefresh } = updates;
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const available = result?.updateAvailable ? result : null;
  const uncertain = updates.applyFailure === 'unknown';
  const stale = updates.applyFailure === 'stale';
  const applicable = available?.canApply && !uncertain && !stale ? available : null;
  const confirming = applicable !== null && confirmTag === applicable.latestTag;
  const draining = system?.draining ?? false;
  const activeProgress = system?.info?.upgradeProgress ?? null;
  const inProgress = queued !== null || activeProgress !== null || draining;
  const recoveryRequired = !activeProgress && !queued && system?.receipt?.status === 'recovery-required';
  const busy = checking || applying || inProgress;
  const checkLabel = uncertain ? 'Check status' : result === null ? 'Check for updates' : 'Check again';
  const notes = result?.body?.trim();

  let status = 'Checks GitHub Releases only when you click.';
  if (recoveryRequired) {
    status = 'Upgrade recovery required. See the latest upgrade receipt.';
  } else if (inProgress && !connected) {
    status = 'Reconnecting during upgrade…';
  } else if (draining || activeProgress !== null) {
    status = upgradePhaseLabel(activeProgress, {
      draining,
      activeDispatches: system?.activeDispatches,
      fallbackTag: queued !== null && activeProgress?.jobId === queued.jobId ? queued.tag : null,
    });
  } else if (queued !== null) {
    status = queued.started ? `Finalizing update to ${queued.tag}…`
      : `Update to ${queued.tag} queued. Follow progress in the upgrade banner.`;
  } else if (uncertain) {
    status = checking ? 'Checking update status…' : 'Update status unknown.';
  } else if (checking) {
    status = 'Checking for updates…';
  } else if (stale) {
    status = 'The restart impact changed. Check again before updating.';
  } else if (applying) {
    status = available !== null ? `Starting update to ${available.latestTag}…` : 'Starting update…';
  } else if (confirming) {
    status = applicable.restartTermBridge === true
      ? `Perga will restart to install ${applicable.latestTag}. Open terminal sessions will disconnect. Save your work first.`
      : `Perga may restart to install ${applicable.latestTag}. Open terminal sessions will disconnect if it restarts.`;
  } else if (system?.webRefreshAvailable && result === null) {
    status = 'A web update is ready. Refresh to load the new interface.';
  } else if (available !== null) {
    status = `${available.latestTag} is available. ${available.canApply
      ? updateImpact(available) : available.cannotApplyReason ?? 'In-app updates are unavailable for this release.'}`;
  } else if (result !== null) {
    status = `Up to date (${result.latestTag}).`;
  }

  const controls = !inProgress && !recoveryRequired ? <span className={styles.updateControls}>
    {confirming ? <>
      <Button label="Confirm update" variant="primary" size="sm" isDisabled={busy}
        onClick={() => {
          setConfirmTag(null);
          onApply(applicable.latestTag, true);
        }} />
      <Button label="Cancel" variant="secondary" size="sm" onClick={() => setConfirmTag(null)} />
    </> : <>
      <Button label={checkLabel} variant="secondary" size="sm" busy={checking} isDisabled={busy} onClick={onCheck} />
      {applicable !== null && <Button label={updates.applyFailure === 'refused' ? 'Try again' : 'Pull & update'} variant="primary" size="sm"
        isDisabled={busy} busy={applying} onClick={() => {
          if (applicable.restartTermBridge === false) onApply(applicable.latestTag, false);
          else setConfirmTag(applicable.latestTag);
        }} />}
      {system?.webRefreshAvailable && <Button label="Refresh" variant="primary" size="sm" isDisabled={busy} onClick={onRefresh} />}
      {result !== null && !result.canApply && result.htmlUrl.startsWith('https://') &&
        <ButtonLink variant="ghost" size="sm" href={result.htmlUrl} target="_blank" rel="noopener noreferrer">View on GitHub</ButtonLink>}
    </>}
  </span> : null;

  return (
    <SettingsSection title="Updates">
      <SettingsList>
        <SettingRow title="Release updates" description={<span className={styles.releaseStatus} role="status">
          {busy && !recoveryRequired && <ActivityIndicator state="working" />}
          <span>{status}</span>
        </span>}
          control={controls} />
      </SettingsList>
      {error !== null && !inProgress && !recoveryRequired && <p className={styles.error} role="alert">{error}</p>}
      {notes && <details key={result?.latestTag} className={styles.releaseNotes}>
        <summary>Release notes</summary>
        <div className={styles.releaseNotesBody}><ReleaseNotesBody text={notes} /></div>
      </details>}
    </SettingsSection>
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
        <Button className={styles.copyDiagnostics} label={copyLabel} variant="secondary" size="sm"
          icon={<Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size="sm" />}
          busy={copyStatus === 'copying'} onClick={() => { void copyDiagnostics(); }}>
          {copyLabel}
        </Button>
        <VisuallyHidden role="status">{copyStatus === 'copied' ? 'Diagnostics copied.' : ''}</VisuallyHidden>
      </div>
      {copyStatus === 'failed' && <p className={styles.error} role="alert">Could not copy diagnostics.</p>}
      {updates && <ReleaseUpdatesSection updates={updates} system={system} />}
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
