import type { ComponentPropsWithRef } from 'react';
import styles from './card-frame.module.css';

/** Shared card shell. Callers own layout, semantics, focus and content. */
export function CardFrame({ className, elevation = 'raised', ...props }: ComponentPropsWithRef<'div'> & {
  /** 'raised' uses --shadow-sheet; 'preview' uses --shadow-preview; 'flat' suppresses the frame shadow. */
  elevation?: 'raised' | 'flat' | 'preview';
}) {
  return <div {...props} className={[styles.frame, elevation === 'raised' ? '' : styles[elevation], className].filter(Boolean).join(' ')} />;
}
