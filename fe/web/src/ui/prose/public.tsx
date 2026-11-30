import type { HTMLAttributes } from 'react';
import styles from './prose.module.css';

export type ProseDensity = 'document' | 'compact';

export function Prose({ as: Tag = 'div', density, className, ...props }: Readonly<
  HTMLAttributes<HTMLElement> & { as?: 'article' | 'div'; density: ProseDensity }
>) {
  return <Tag {...props} className={[styles.prose, styles[density], className].filter(Boolean).join(' ')} />;
}

/** Markdown presentation shared by reports, replies and compact previews. */
export { styles as proseClasses };
