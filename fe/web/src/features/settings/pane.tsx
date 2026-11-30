import { List, ListItem } from '../../ui/list/public.tsx';
import { StatusDot } from '../../ui/activity-indicator/public.tsx';
import { useId, type ReactNode } from 'react';

import { settingsSection, type SettingsSection as SectionId } from './navigation.tsx';
import styles from './settings.module.css';

/** A pane: its heading, one sentence saying what the group is for, and its rows. */
export function SettingsPane({ category, lede: ledeOverride, children }: Readonly<{
  category: SectionId;
  lede?: string;
  children: ReactNode;
}>) {
  const { label, lede: defaultLede } = settingsSection(category);
  const lede = ledeOverride ?? defaultLede;
  const headingId = `nc-settings-${category}`;
  return (
    <section className={styles.group} aria-labelledby={headingId}>
      <header className={styles.paneHeader}>
        <h3 id={headingId} className={styles.categoryHeading}>{label}</h3>
        {lede !== undefined && <p className={styles.lede}>{lede}</p>}
      </header>
      {children}
    </section>
  );
}

export function SettingsSection({ title, headingAction, meta, busy, children }: Readonly<{
  title: string;
  headingAction?: ReactNode;
  meta?: ReactNode;
  busy?: boolean;
  children: ReactNode;
}>) {
  const headingId = useId();
  return (
    <section className={styles.settingsSection} aria-labelledby={headingId} aria-busy={busy || undefined}>
      <header className={styles.sectionHeader}>
        <div className={styles.sectionHeading}>
          <h4 id={headingId} className={styles.eyebrow}>{title}</h4>
          {headingAction}
        </div>
        {meta}
      </header>
      {children}
    </section>
  );
}

export function SettingsList({ children }: Readonly<{ children: ReactNode }>) {
  return <List hasDividers>{children}</List>;
}

/** Inline status mark with a dot shared across Planners and About. */
export function SettingStatus({ label, variant }: Readonly<{
  label: string;
  variant: 'success' | 'warning' | 'neutral';
}>) {
  return (
    <span className={styles.statusIndicator} data-nc-status-tone={variant}>
      <StatusDot tone={variant === 'warning' ? 'attention' : variant} />
      <span>{label}</span>
    </span>
  );
}

export function SettingRow({
  title, description, startContent, control, stackControlOnMobile = true,
}: Readonly<{
  title: ReactNode;
  /** One sentence. Omitted when the title already says everything. */
  description?: ReactNode;
  /** An icon or other visual before the title. */
  startContent?: ReactNode;
  control: ReactNode;
  stackControlOnMobile?: boolean;
}>) {
  return (
    <ListItem
      className={`${styles.row} ${stackControlOnMobile ? styles.controlRow : ''}`}
      label={<span className={styles.rowTitle}>{title}</span>}
      description={description}
      startContent={startContent}
      endContent={control}
    />
  );
}
