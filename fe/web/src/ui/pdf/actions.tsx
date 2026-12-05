import { ButtonLink } from '../button/public.tsx';
import { Icon } from '../icon/public.tsx';
import styles from './pdf.module.css';

export function PdfFileActions({ url, downloadUrl }: Readonly<{ url: string; downloadUrl?: string }>) {
  return <div className={styles.controls}>
    <ButtonLink size="sm" variant="ghost" href={url} target="_blank" rel="noopener noreferrer"
      aria-label="Open PDF in new tab" title="Open in new tab">
      <Icon name="external-link" size="sm" />
    </ButtonLink>
    <ButtonLink size="sm" variant="ghost" href={downloadUrl ?? url} download
      aria-label="Download PDF" title="Download">
      <Icon name="download" size="sm" />
    </ButtonLink>
  </div>;
}
