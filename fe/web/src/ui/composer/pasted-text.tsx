import { Button } from '../button/public.tsx';
import { Popover } from '../popover/public.tsx';
import styles from './composer.module.css';

export function PastedText({ label, text, disabled, expand }: Readonly<{
  label: string;
  text: string;
  disabled: boolean;
  expand: () => void;
}>) {
  return <Popover label="Pasted text" alignment="start" isEnabled={!disabled} hasCloseButton={false}
    content={<div className={styles.pastePreview}>
      <pre className={styles.pasteText}>{text}</pre>
      <Button label="Expand" variant="ghost" size="sm" onClick={expand} />
    </div>}>
    <button type="button" className={styles.tokenLabel} disabled={disabled} aria-label={`Preview pasted text · ${label}`}>{label}</button>
  </Popover>;
}
