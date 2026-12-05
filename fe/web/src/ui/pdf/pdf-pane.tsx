import { useEffect, useRef } from 'react';
import { getDocument, GlobalWorkerOptions, PasswordException, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

import { LoadingStatus } from '../loading-status/public.tsx';
import { useState } from '../state/public.ts';
import { PdfFileActions } from './actions.tsx';
import { PdfPage, useFitWidth } from './pdf-page.tsx';
import { PdfReader } from './pdf-reader.tsx';
import type { PdfViewerProps } from './types.ts';
import styles from './pdf.module.css';

type OpenPdf = Readonly<{ document: PDFDocumentProxy; firstPage: PDFPageProxy }>;

export function PdfPane({ url, downloadUrl, title, mode = 'full', onLoad, onError, onSelectionChange }: PdfViewerProps) {
  const [pdf, setPdf] = useState<OpenPdf | null>(null);
  const [error, setError] = useState<'password' | 'failed' | null>(null);
  const pdfLoaded = useRef(onLoad);
  const pdfError = useRef(onError);
  pdfLoaded.current = onLoad;
  pdfError.current = onError;
  const activeDocument = useRef<PDFDocumentProxy | null>(null);

  useEffect(() => () => {
    void activeDocument.current?.loadingTask.destroy();
    activeDocument.current = null;
  }, []);

  useEffect(() => {
    GlobalWorkerOptions.workerSrc = workerUrl;
    const task = getDocument({
      url,
      withCredentials: true,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
      iccUrl: '/pdfjs/iccs/',
      wasmUrl: '/pdfjs/wasm/',
      // Prefer on-demand ranges when the server supports them. PDF.js still reads the full response without ranges.
      disableAutoFetch: true,
      disableStream: true,
      enableXfa: false,
    });
    let cancelled = false;
    let accepted = false;
    setError(null);
    void task.promise.then(async document => ({ document, firstPage: await document.getPage(1) })).then(next => {
      if (cancelled) return;
      const previous = activeDocument.current;
      accepted = true;
      activeDocument.current = next.document;
      setPdf(next);
      void previous?.loadingTask.destroy();
      pdfLoaded.current?.({ pageCount: next.document.numPages });
    }, (error: unknown) => {
      if (cancelled) return;
      const reason = error instanceof PasswordException ? 'password' : 'failed';
      setError(reason);
      pdfError.current?.(reason);
      void task.destroy();
    });
    return () => {
      cancelled = true;
      if (!accepted && !task.destroyed) void task.destroy();
    };
  }, [url, setError, setPdf]);

  if (pdf === null) {
    if (error === null) return <LoadingStatus>Loading PDF…</LoadingStatus>;
    return <div className={styles.notice}>
      <p role="status">{error === 'password' ? 'This PDF is password protected.' : 'Could not open this PDF.'}</p>
      <PdfFileActions url={url} downloadUrl={downloadUrl} />
    </div>;
  }

  return mode === 'preview'
    ? <PdfPreview pdf={pdf} title={title} />
    : <PdfReader {...pdf} title={title} url={url} downloadUrl={downloadUrl} onSelectionChange={onSelectionChange} />;
}

function PdfPreview({ pdf, title }: Readonly<{ pdf: OpenPdf; title: string }>) {
  const container = useRef<HTMLDivElement | null>(null);
  const width = useFitWidth(container);
  const count = pdf.document.numPages;
  const size = pdf.firstPage.getViewport({ scale: 1 });
  return <div className={styles.preview} ref={container} aria-label={title}>
    <PdfPage document={pdf.document} number={1} initialPage={pdf.firstPage} fallbackSize={size}
      width={Math.min(width, 240 * size.width / size.height)} visible />
    <p>{count} {count === 1 ? 'page' : 'pages'}</p>
  </div>;
}
