import { useId, type ReactNode } from 'react';
import { Icon } from '../icon/public.tsx';
import { SpringRotation } from '../motion/rotation.tsx';
import styles from './chronology.module.css';

export function ChronologyLine({ mark, children, meta }: Readonly<{
  mark?: ReactNode;
  children: ReactNode;
  meta?: ReactNode;
}>) {
  return <div className={styles.row}>
    <span className={styles.axis} aria-hidden="true">{mark}</span>
    <span className={styles.label}>{children}</span>
    {meta != null && <span className={styles.meta}>{meta}</span>}
  </div>;
}

/** A controlled disclosure on the shared icon axis. Mounting the panel can preserve reading state. */
export function ChronologyFold({ mark, label, summary, meta, open, onOpenChange, children, keepMounted = false, call }: Readonly<{
  mark?: ReactNode;
  label?: string;
  summary: ReactNode;
  meta?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  keepMounted?: boolean;
  call?: string;
}>) {
  const panelId = useId();
  return <>
    <button type="button" tabIndex={0} className={`${styles.row} ${styles.toggle}`} data-nc-chronology-toggle=""
      data-nc-call={call} aria-label={label} aria-expanded={open} aria-controls={open || keepMounted ? panelId : undefined}
      onClick={() => onOpenChange(!open)}>
      <span className={styles.axis} aria-hidden="true">{mark}</span>
      <span className={styles.label}>{summary}</span>
      <span className={styles.trailing}>
        {meta != null && <span className={styles.meta}>{meta}</span>}
        <SpringRotation className={styles.chevron} angle={open ? 90 : 0}>
          <Icon name="chevron-right" size="xs" />
        </SpringRotation>
      </span>
    </button>
    {(open || keepMounted) && <div id={panelId} className={styles.branch} hidden={!open}>{children}</div>}
  </>;
}
