import { useId, type ReactNode } from 'react';
import { Icon } from '../icon/public.tsx';
import styles from './header.module.css';

export type DrawerTitleDialogAction = Readonly<{ label: string; onOpen: () => void }>;

/** Keep the heading's text as its name, including when it opens a dialog. */
export function DrawerTitle({ title, id, className, tooltip, dialogAction }: Readonly<{
  title: ReactNode;
  id?: string;
  className: string;
  tooltip?: string;
  dialogAction?: DrawerTitleDialogAction;
}>) {
  const descriptionId = useId();
  return <h2 id={id} className={className} title={tooltip}>
    {dialogAction === undefined ? title : <>
      <button type="button" className={styles.titleDialogAction} aria-haspopup="dialog" aria-describedby={descriptionId}
        /* Keyboard and assistive technology activation use a click with no pointer click count. */
        onClick={event => { if (event.detail === 0) dialogAction.onOpen(); }}
        onDoubleClick={event => { event.currentTarget.focus({ preventScroll: true }); dialogAction.onOpen(); }}>{title}</button>
      <span id={descriptionId} hidden>{dialogAction.label}</span>
    </>}
  </h2>;
}

/** One title and collapse row for a reading surface. Delete is an independent,
 * optional resource action; the caller owns its confirmation and permission.
 * A host may mark its surface with `data-nc-header-scope` to reveal that
 * action on hover/focus anywhere in the surface, while keeping it tabbable. */
export function DrawerHeader({ title, titleId, titleDialogAction, titleActions, status, children, closeLabel, closeTitle = closeLabel, onClose, onDelete, deleteLabel }: {
  title: ReactNode;
  titleId?: string;
  titleDialogAction?: DrawerTitleDialogAction;
  titleActions?: ReactNode;
  status?: ReactNode;
  children?: ReactNode;
  closeLabel: string;
  closeTitle?: string;
  onClose: () => void;
  onDelete?: () => void;
  deleteLabel?: string;
}) {
  return <header className={styles.header}>
    {titleActions !== undefined && <span className={styles.titleActions}>{titleActions}</span>}
    <DrawerTitle title={title} id={titleId} className={styles.title}
      tooltip={typeof title === 'string' ? title : undefined} dialogAction={titleDialogAction} />
    {children}
    {status !== undefined && <span className={styles.status}>{status}</span>}
    {onDelete !== undefined && <button type="button" data-nc-role="icon" className={`${styles.close} ${styles.delete}`}
      aria-label={deleteLabel ?? 'Delete'} title={deleteLabel ?? 'Delete'} onClick={onDelete}>
      <Icon name="delete" size="sm" />
    </button>}
    <button type="button" data-nc-role="icon" className={styles.close} aria-label={closeLabel} title={closeTitle} onClick={onClose}>
      <Icon name="panel-right" />
    </button>
  </header>;
}
