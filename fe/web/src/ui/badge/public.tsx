import type { ReactNode } from 'react';
import styles from './badge.module.css';

export function Badge({ children }: Readonly<{ children: ReactNode }>) {
  return <span className={styles.badge} data-nc-badge="">{children}</span>;
}
