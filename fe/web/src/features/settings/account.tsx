import type { ReactNode } from 'react';
import type { SessionIdentity } from '../../../../core/api/auth.ts';
import { IconButton } from '../../ui/button/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { MetadataList, MetadataListItem } from '../../ui/list/public.tsx';
import { writeClipboardText } from '../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../ui/state/public.ts';
import { VisuallyHidden } from '../../ui/visually-hidden/public.tsx';
import { SettingRow, SettingsList, SettingsPane, SettingsSection } from './pane.tsx';
import styles from './settings.module.css';

const RESET_COMMAND = 'perga auth passwd';

function AccountSecurity() {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copyCommand() {
    try {
      await writeClipboardText(RESET_COMMAND);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  }

  return <SettingsSection title="Security">
    <SettingsList>
      <SettingRow title="Reset password" description="Run this command on the Perga host." control={
        <span className={styles.command}>
          <code className={styles.codeChip}>{RESET_COMMAND}</code>
          <IconButton label="Copy password reset command" variant="ghost" size="sm"
            icon={<Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size="sm" />}
            onClick={() => { void copyCommand(); }} />
          <VisuallyHidden role="status">
            {copyStatus === 'copied' ? 'Password reset command copied.' : ''}
          </VisuallyHidden>
        </span>
      } />
    </SettingsList>
    {copyStatus === 'failed' && <p className={styles.error} role="alert">Could not copy command.</p>}
  </SettingsSection>;
}

export function AccountPane({ user, setup }: Readonly<{ user: SessionIdentity; setup?: ReactNode }>) {
  if (user.mode === 'local') {
    return <SettingsPane category="account"
      lede="Set a password to sign in from your phone or local network when network access is enabled. Your local data stays in this workspace.">
      {setup}
    </SettingsPane>;
  }

  return <SettingsPane category="account" lede="Password protection is active.">
    <SettingsSection title="Profile">
      <MetadataList>
        <MetadataListItem label="Username"><span className={styles.machineValue}>{user.username}</span></MetadataListItem>
        <MetadataListItem label="Display name">{user.displayName}</MetadataListItem>
      </MetadataList>
    </SettingsSection>
    <AccountSecurity />
  </SettingsPane>;
}
