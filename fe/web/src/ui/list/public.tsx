import { useId, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import styles from './list.module.css';

export function List({
  hasDividers, density = 'balanced', className, role = 'list', ...props
}: ComponentPropsWithoutRef<'ul'> & { hasDividers?: boolean; density?: 'compact' | 'balanced' }) {
  // Keep list semantics when the marker is hidden, including in Safari with VoiceOver.
  return <ul role={role} {...props} className={[styles.list, styles[density], hasDividers && styles.dividers, className].filter(Boolean).join(' ')} />;
}

type ListItemProps = Omit<ComponentPropsWithoutRef<'li'>, 'onClick' | 'children'> & {
  label: ReactNode;
  description?: ReactNode;
  startContent?: ReactNode;
  endContent?: ReactNode;
  onClick?: () => void;
};

/** Action rows have one native control over the row. Rows with separate controls use endContent and omit onClick. */
export function ListItem({
  label, description, startContent, endContent, onClick, className, 'aria-describedby': describedBy, ...props
}: ListItemProps) {
  const labelId = useId();
  return <li {...props} className={[styles.item, className].filter(Boolean).join(' ')}
    aria-describedby={onClick === undefined ? describedBy : undefined}>
    {onClick !== undefined && <button type="button" className={styles.action} onClick={onClick}
      aria-labelledby={labelId} aria-describedby={describedBy} />}
    {startContent != null && <span className={styles.start}>{startContent}</span>}
    <span className={styles.body}>
      <span id={onClick === undefined ? undefined : labelId} className={styles.label}>{label}</span>
      {description != null && <span className={styles.description}>{description}</span>}
    </span>
    {endContent != null && <span className={styles.end}>{endContent}</span>}
  </li>;
}

export function MetadataList({ title, className, children }: {
  title: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  return <section className={[styles.metadata, className].filter(Boolean).join(' ')} aria-labelledby={titleId}>
    <div id={titleId}>{title}</div>
    <dl className={styles.terms}>{children}</dl>
  </section>;
}

export function MetadataListItem({ label, children }: { label: ReactNode; children: ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}
