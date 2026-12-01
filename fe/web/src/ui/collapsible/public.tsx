import { Collapsible as BaseCollapsible } from '@base-ui/react/collapsible';
import type { ReactNode } from 'react';
import { Icon } from '../icon/public.tsx';
import { SpringRotation } from '../motion/rotation.tsx';
import { useState } from '../state/public.ts';
import styles from './collapsible.module.css';

type DisclosureState = {
  isOpen?: boolean;
  defaultIsOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
};

export function useCollapsible({ isCollapsible: { isOpen, defaultIsOpen = false, onOpenChange } }: { isCollapsible: DisclosureState }) {
  const [internalOpen, setOpen] = useState(defaultIsOpen);
  const open = isOpen ?? internalOpen;
  return { isOpen: open, toggle: () => {
    if (isOpen === undefined) setOpen(!open);
    onOpenChange?.(!open);
  } };
}

export function Collapsible({ isOpen, defaultIsOpen, onOpenChange, chevronPosition, trigger, children }: DisclosureState & {
  trigger: ReactNode;
  children: ReactNode;
  chevronPosition?: 'start' | 'end';
}) {
  const disclosure = useCollapsible({ isCollapsible: { isOpen, defaultIsOpen, onOpenChange } });
  const chevron = <SpringRotation className={styles.chevron} angle={disclosure.isOpen ? 90 : 0}><Icon name="chevron-right" size="sm" /></SpringRotation>;
  return <BaseCollapsible.Root open={disclosure.isOpen} onOpenChange={disclosure.toggle}>
    <BaseCollapsible.Trigger className={styles.trigger}>
      {chevronPosition === 'start' ? <>{chevron}{trigger}</> : <>{trigger}{chevron}</>}
    </BaseCollapsible.Trigger>
    <BaseCollapsible.Panel keepMounted>{children}</BaseCollapsible.Panel>
  </BaseCollapsible.Root>;
}
