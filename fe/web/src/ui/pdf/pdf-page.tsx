import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { TextLayer, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';

import { useState } from '../state/public.ts';
import styles from './pdf.module.css';

type PageSize = Readonly<{ width: number; height: number }>;

export function useFitWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, setWidth]);
  return width;
}

/** The paper stays in the scroll layout while its offscreen bitmap and text are released. */
export function PdfPage({ document, number, initialPage, fallbackSize, width, visible, selectable = false }: Readonly<{
  document: PDFDocumentProxy;
  number: number;
  initialPage?: PDFPageProxy;
  fallbackSize: PageSize;
  width: number;
  visible: boolean;
  selectable?: boolean;
}>) {
  const frame = useRef<HTMLDivElement | null>(null);
  const loadedPage = useRef<PDFPageProxy | null>(null);
  const [size, setSize] = useState<PageSize | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dimensions = size ?? fallbackSize;

  useEffect(() => { loadedPage.current = null; }, [document]);

  useEffect(() => {
    const container = frame.current;
    if (container === null) return;
    if (!visible) {
      releaseFrame(container);
      loadedPage.current?.cleanup();
      return;
    }
    if (width <= 0) return;
    let cancelled = false;
    let cancelRender: (() => void) | undefined;

    void Promise.resolve(loadedPage.current ?? initialPage ?? document.getPage(number)).then(async page => {
      if (cancelled) return;
      loadedPage.current = page;
      const base = page.getViewport({ scale: 1 });
      if (initialPage === undefined) {
        setSize(previous => previous?.width === base.width && previous.height === base.height
          ? previous : { width: base.width, height: base.height });
      }
      const viewport = page.getViewport({ scale: width / base.width });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const canvas = window.document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width * dpr);
      canvas.height = Math.ceil(viewport.height * dpr);
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `PDF page ${number}`);
      const bitmap = page.render({ canvas, viewport, transform: [dpr, 0, 0, dpr, 0, 0] });
      const layer = selectable ? createTextLayer(page, viewport, number) : null;
      cancelRender = () => {
        bitmap.cancel();
        layer?.task.cancel();
        if (canvas.parentNode === null) canvas.width = canvas.height = 0;
      };

      const [, text] = await Promise.all([bitmap.promise, layer?.task.render().then(() => layer.element, () => null)]);
      if (cancelled) return;

      // Keep the current bitmap visible until its replacement is ready.
      releaseFrame(container);
      container.append(canvas);
      if (text) container.append(text);
      setError(null);
    }).catch(() => {
      if (!cancelled) setError(document.loadingTask.docId);
    });

    return () => {
      cancelled = true;
      cancelRender?.();
    };
  }, [document, initialPage, number, selectable, setError, setSize, visible, width]);

  useEffect(() => {
    const container = frame.current;
    return () => {
      if (container !== null) releaseFrame(container);
      loadedPage.current?.cleanup();
      loadedPage.current = null;
    };
  }, []);

  return <div className={styles.paper} data-nc-pdf-sheet={number}
    style={{ width, aspectRatio: `${dimensions.width} / ${dimensions.height}` }}>
    <div ref={frame} className={styles.rendered} />
    {visible && error === document.loadingTask.docId && <p role="status">Could not render page {number}.</p>}
  </div>;
}

function createTextLayer(page: PDFPageProxy, viewport: ReturnType<PDFPageProxy['getViewport']>, number: number) {
  const element = document.createElement('div');
  element.className = styles.textLayer;
  element.dataset.ncPdfPage = String(number);
  element.style.setProperty('--total-scale-factor', String(viewport.scale * viewport.userUnit));
  const task = new TextLayer({ textContentSource: page.streamTextContent(), container: element, viewport });
  return { element, task };
}

function releaseFrame(frame: HTMLDivElement) {
  const canvas = frame.querySelector('canvas');
  if (canvas !== null) canvas.width = canvas.height = 0;
  frame.replaceChildren();
}
