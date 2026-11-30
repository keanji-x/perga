import type { ReactNode } from 'react';
import { Collapsible } from '../collapsible/public.tsx';
import { useState } from '../state/public.ts';
import styles from './composer.module.css';

/** The panel keeps its input drafts and queue selection while folded. */
export function ComposerDrawer({ count, label, children }: Readonly<{
  count: number;
  label: string;
  children: ReactNode;
}>) {
  const [open, setOpen] = useState(true);
  return <div className={styles.drawer} data-nc-composer-drawer="">
    <Collapsible isOpen={open} onOpenChange={setOpen}
      trigger={<span aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`} className={styles.drawerLabel}>
        <span className={styles.drawerCount}>{count}</span> {label}
      </span>}>
      {children}
    </Collapsible>
  </div>;
}
