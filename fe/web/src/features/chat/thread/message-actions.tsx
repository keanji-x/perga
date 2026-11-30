import { IconButton } from '../../../ui/button/public.tsx';
import { Icon, type IconName } from '../../../ui/icon/public.tsx';
import styles from './meta.module.css';

const actionIcons = Object.freeze({
  copy: 'copy',
  copied: 'check',
  edit: 'edit',
  regenerate: 'refresh',
  undo: 'undo',
  return: 'return',
} satisfies Record<string, IconName>);

export type MessageAction = Readonly<{
  id: string;
  kind: keyof typeof actionIcons;
  label: string;
  tooltip?: string;
  disabled?: boolean;
  run: () => void;
}>;

/** The same glyph, size, color and hit target for response and queued-message actions. */
export function MessageActions({ actions, label = 'Response actions' }: Readonly<{
  actions: readonly MessageAction[]; label?: string;
}>) {
  return <div className={styles.actions} role="group" aria-label={label}>
    {actions.map(action => <IconButton key={action.id} label={action.label} tooltip={action.tooltip}
      icon={<Icon name={actionIcons[action.kind]} size="xs" className={styles.icon} />} className={styles.action} variant="ghost" size="sm"
      isDisabled={action.disabled} onClick={action.run} />)}
  </div>;
}
