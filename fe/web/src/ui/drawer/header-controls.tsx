import type { HTMLAttributes, MouseEvent, ReactNode } from 'react';
import { ActivityIndicator } from '../activity-indicator/public.tsx';
import { Icon } from '../icon/public.tsx';
import { Popover } from '../popover/public.tsx';
import styles from './header-controls.module.css';

export type DrawerHeaderNoticeTone = 'live' | 'warning' | 'error' | 'muted';

/** Quiet muted icon-button styling shared by drawer header overflow and utility triggers. */
export const drawerHeaderMenuButtonClass = styles.menuButton;

/** Horizontal row of trailing controls aligned inside a 44px DrawerHeader. */
export function DrawerHeaderControls({ className, ...props }: Readonly<HTMLAttributes<HTMLDivElement>>) {
  return <div {...props} className={className === undefined ? styles.controls : `${styles.controls} ${className}`} />;
}

/** Single-line quiet header signal shared by Conversation and Terminal drawers. */
export function DrawerHeaderNotice({ label, tone, role }: Readonly<{
  label: string;
  tone: DrawerHeaderNoticeTone;
  role?: 'status';
}>) {
  return (
    <span className={styles.notice} data-nc-tone={tone} role={role}>
      {tone === 'warning' && <ActivityIndicator state="attention" />}
      {tone === 'error' && <ActivityIndicator state="failed" />}
      <span className={styles.noticeText}>{label}</span>
    </span>
  );
}

/** Read-only header metadata block placed at the top of a drawer's overflow menu. */
export function DrawerHeaderMenuMeta({ eyebrow, selectable = false, children }: Readonly<{
  eyebrow?: string;
  selectable?: boolean;
  children: ReactNode;
}>) {
  return (
    <div className={selectable ? `${styles.menuMeta} ${styles.menuMetaSelectable}` : styles.menuMeta} role="note">
      {eyebrow !== undefined && <span className={styles.eyebrow}>{eyebrow}</span>}
      {children}
    </div>
  );
}

/** Shared popover switcher trigger and list shell for drawer headers. */
export function DrawerSwitcher({ label, width, isOpen, onOpenChange, triggerLabel, leading, count, children }: Readonly<{
  label: string;
  width: number;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  triggerLabel: string;
  leading: ReactNode;
  count?: number;
  children: ReactNode;
}>) {
  return (
    <Popover
      label={label}
      placement="below"
      alignment="end"
      width={width}
      hasCloseButton={false}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      content={<div className={styles.switcherGroups}>{children}</div>}
    >
      <button type="button" className={styles.switcherTrigger} aria-label={triggerLabel}>
        {leading}
        {count !== undefined && <span className={styles.switcherCount}>{count}</span>}
        <Icon name="chevron-down" size="sm" />
      </button>
    </Popover>
  );
}

/** Labeled section inside a DrawerSwitcher popover. */
export function DrawerSwitcherGroup({ title, children }: Readonly<{
  title: string;
  children: ReactNode;
}>) {
  return (
    <div role="group" aria-label={title} className={styles.switcherGroup}>
      <p className={styles.eyebrow}>{title}</p>
      {children}
    </div>
  );
}

/** Selectable row inside a DrawerSwitcher popover. */
export function DrawerSwitcherRow({ icon, label, secondary, meta, current = false, disabled = false, onClick }: Readonly<{
  icon: ReactNode;
  label: string;
  secondary?: string;
  meta?: string | null;
  current?: boolean;
  disabled?: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}>) {
  return (
    <button
      type="button"
      className={styles.switcherRow}
      aria-current={current ? 'true' : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={styles.switcherIcon} aria-hidden="true">{icon}</span>
      <span className={styles.switcherText}>
        <span className={styles.switcherLabel}>{label}</span>
        {secondary !== undefined && <span className={styles.switcherSecondary}>{secondary}</span>}
      </span>
      {meta != null && <span className={styles.switcherMeta}>{meta}</span>}
    </button>
  );
}
