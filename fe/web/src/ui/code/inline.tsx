import type { HTMLAttributes } from 'react';
import styles from './code.module.css';

export function InlineCode({ className, ...props }: Readonly<HTMLAttributes<HTMLElement>>) {
  return <code {...props} className={[styles.inline, className].filter(Boolean).join(' ')} />;
}
