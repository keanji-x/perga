import { useEffect, type ComponentType } from 'react';

import { LoadingStatus } from '../loading-status/public.tsx';
import { useState } from '../state/public.ts';
import { PdfFileActions } from './actions.tsx';
import type { PdfViewerProps } from './types.ts';
import styles from './pdf.module.css';

export type { PdfSelection, PdfViewerProps } from './types.ts';

/** Loads PDF.js on demand. Changes to the URL keep the reading position until a replacement opens. */
export function PdfViewer(props: PdfViewerProps) {
  const [Pane, setPane] = useState<ComponentType<PdfViewerProps> | null>(null);
  const [failed, setFailed] = useState(false);
  const { onError } = props;

  useEffect(() => {
    let cancelled = false;
    import('./pdf-pane.tsx').then(
      module => { if (!cancelled) setPane(() => module.PdfPane); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [setFailed, setPane]);

  useEffect(() => { if (failed) onError?.('failed'); }, [failed, onError]);

  if (Pane !== null) return <Pane {...props} />;
  if (!failed) return <LoadingStatus>Loading PDF…</LoadingStatus>;
  return <div className={styles.notice}>
    <p role="status">Could not open this PDF.</p>
    <PdfFileActions url={props.url} downloadUrl={props.downloadUrl} />
  </div>;
}
