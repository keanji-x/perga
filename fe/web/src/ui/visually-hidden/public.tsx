import type { HTMLAttributes } from 'react';
import styles from './visually-hidden.module.css';

/** Removes the content from the visual layout while keeping it available to assistive technology. */
export function VisuallyHidden({ as: Element = 'span', className, ...props }: HTMLAttributes<HTMLElement> & { as?: 'span' | 'div' }) {
  return <Element {...props} className={[styles['sr-only'], className].filter(Boolean).join(' ')} />;
}
