import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import type { ReactNode } from 'react';
import styles from './segmented-control.module.css';

export function SegmentedControl({ label, value, onChange, size = 'md', isDisabled, children }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  size?: 'sm' | 'md';
  isDisabled?: boolean;
  children: ReactNode;
}) {
  return <RadioGroup<string> className={styles.group} data-nc-size={size} aria-label={label}
    value={value} onValueChange={onChange} disabled={isDisabled}>{children}</RadioGroup>;
}

export function SegmentedControlItem({ value, label, icon }: { value: string; label: string; icon?: ReactNode }) {
  return <Radio.Root value={value} className={styles.item}>{icon}{label}</Radio.Root>;
}
