import { useId } from 'react';
import styles from './divider.module.css';

export function Divider({ label }: Readonly<{ label?: string }>) {
  const labelId = useId();
  return label === undefined
    ? <hr className={styles.rule} />
    : <div className={styles.labeled} role="separator" aria-labelledby={labelId}>
        <span id={labelId}>{label}</span>
      </div>;
}
