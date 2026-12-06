import { Icon, type IconName } from '../icon/public.tsx';
import styles from './ref-chip.module.css';

export type RefChipTone = 'report' | 'file' | 'source' | 'entity' | 'session';

export type RefChipItem = Readonly<{
  id: string;
  tone: RefChipTone;
  label: string;
  meta?: string;
  quote?: string;
}>;

const TONE_ICON: Readonly<Record<RefChipTone, IconName>> = Object.freeze({
  report: 'book-open',
  session: 'chat',
  file: 'file',
  source: 'link',
  entity: 'pin',
});

/** Presentational typed reference card used in Composer quote strips and sent Chat messages. */
export function RefChip({
  item,
  surface = 'composer',
  onOpen,
  onRemove,
  disabled = false,
}: Readonly<{
  item: RefChipItem;
  surface?: 'composer' | 'message';
  onOpen?: () => void;
  onRemove?: () => void;
  disabled?: boolean;
}>) {
  const icon = <span className={styles.icon}><Icon name={TONE_ICON[item.tone]} size="xs" /></span>;
  const header = (
    <span className={styles.head}>
      {icon}
      <span className={styles.label}>{item.label}</span>
      {item.meta !== undefined && item.meta !== '' && (
        <span className={styles.meta}>{item.meta}</span>
      )}
    </span>
  );
  const body = (
    <>
      {header}
      {item.quote !== undefined && item.quote !== '' && (
        <span className={styles.quote}>“{item.quote}”</span>
      )}
    </>
  );

  return (
    <div
      className={styles.chip}
      data-nc-ref-chip={item.tone}
      data-nc-ref-surface={surface}
    >
      {onOpen !== undefined ? (
        <button
          type="button"
          className={styles.trigger}
          onClick={onOpen}
          title={item.quote ? `${item.label}: ${item.quote}` : item.label}
        >
          {body}
        </button>
      ) : (
        <div className={styles.staticBody} title={item.quote ? `${item.label}: ${item.quote}` : item.label}>
          {body}
        </div>
      )}
      {onRemove !== undefined && (
        <button
          type="button"
          className={styles.remove}
          disabled={disabled}
          aria-label={`Remove reference ${item.label}`}
          onClick={onRemove}
        >
          <Icon name="close" size="xs" />
        </button>
      )}
    </div>
  );
}

/** Stacked strip of quoted references attached above the composer. */
export function ComposerRefStrip({
  items,
  onOpen,
  onRemove,
  disabled = false,
}: Readonly<{
  items: readonly RefChipItem[];
  onOpen?: (id: string) => void;
  onRemove?: (id: string) => void;
  disabled?: boolean;
}>) {
  if (items.length === 0) return null;
  return (
    <div className={styles.strip} data-nc-ref-strip="">
      {items.map((item) => (
        <RefChip
          key={item.id}
          item={item}
          surface="composer"
          disabled={disabled}
          onOpen={onOpen === undefined ? undefined : () => onOpen(item.id)}
          onRemove={onRemove === undefined ? undefined : () => onRemove(item.id)}
        />
      ))}
    </div>
  );
}
