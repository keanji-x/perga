import { IconButton } from '../button/public.tsx';
import { Icon } from '../icon/public.tsx';
import styles from './composer-attachments.module.css';

export function AttachmentThumbnail({ src, label, onOpen, onRemove }: Readonly<{
  src: string;
  label: string;
  onOpen: (trigger: HTMLButtonElement) => void;
  onRemove?: () => void;
}>) {
  return <div className={styles.thumb}>
    <button type="button" className={styles.preview} aria-label={`Open ${label}`} aria-haspopup="dialog"
      onClick={event => onOpen(event.currentTarget)}>
      <img src={src} alt="" />
    </button>
    {onRemove !== undefined && <IconButton label={`Remove ${label}`} icon={<Icon name="close" size="xs" />}
      className={styles.remove} variant="secondary" size="sm" onClick={onRemove} />}
  </div>;
}
