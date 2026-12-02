import { useId, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import styles from './list.module.css';

export function List({
  hasDividers, density = 'balanced', className, role = 'list', ...props
}: ComponentPropsWithoutRef<'ul'> & { hasDividers?: boolean; density?: 'compact' | 'balanced' }) {
  // Keep list semantics when the marker is hidden, including in Safari with VoiceOver.
  return <ul role={role} {...props} className={[styles.list, styles[density], hasDividers && styles.dividers, className].filter(Boolean).join(' ')} />;
}

type ListRowProps = Omit<ComponentPropsWithoutRef<'li'>, 'onClick'>;

/** Shares the list's row styling for caller-owned content and layout. */
export function ListRow({ className, ...props }: ListRowProps) {
  return <li {...props} className={[styles.item, className].filter(Boolean).join(' ')} />;
}

type ListItemProps = Omit<ListRowProps, 'children'> & {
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
  return <ListRow {...props} className={className}
    aria-describedby={onClick === undefined ? describedBy : undefined}>
    {onClick !== undefined && <button type="button" className={styles.action} onClick={onClick}
      aria-labelledby={labelId} aria-describedby={describedBy} />}
    {startContent != null && <span className={styles.start}>{startContent}</span>}
    <span className={styles.body}>
      <span id={onClick === undefined ? undefined : labelId} className={styles.label}>{label}</span>
      {description != null && <span className={styles.description}>{description}</span>}
    </span>
    {endContent != null && <span className={styles.end}>{endContent}</span>}
  </ListRow>;
}

export function MetadataList({ className, children }: { className?: string; children: ReactNode }) {
  return <dl className={[styles.terms, className].filter(Boolean).join(' ')}>{children}</dl>;
}

export function MetadataListItem({ label, children }: { label: ReactNode; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}
