import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';

import { Button, IconButton } from '../button/public.tsx';
import { Icon } from '../icon/public.tsx';
import { useDomSelectionAction } from '../selection-action/public.tsx';
import { useState } from '../state/public.ts';
import { PdfFileActions } from './actions.tsx';
import { PdfPage, useFitWidth } from './pdf-page.tsx';
import type { PdfSelection, PdfViewerProps } from './types.ts';
import styles from './pdf.module.css';

type ReadingPosition = Readonly<{ page: number; offset: number }>;
const MIN_ZOOM = 50;
const MAX_ZOOM = 250;
const ZOOM_STEP = 25;

export function PdfReader({ document, firstPage, title, url, downloadUrl, onSelectionChange }: Readonly<{
  document: PDFDocumentProxy;
  firstPage: PDFPageProxy;
}> & Pick<PdfViewerProps, 'title' | 'url' | 'downloadUrl' | 'onSelectionChange'>) {
  const scrollport = useRef<HTMLDivElement | null>(null);
  const sheets = useRef<HTMLDivElement | null>(null);
  const position = useRef<ReadingPosition>({ page: 1, offset: 0 });
  const programmaticTop = useRef<number | null>(null);
  const selectionReporter = useRef(onSelectionChange);
  selectionReporter.current = onSelectionChange;
  const [current, setCurrent] = useState(1);
  const [draft, setDraft] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set([1]));
  const fitWidth = useFitWidth(scrollport);
  const hasWidth = fitWidth > 0;
  const count = document.numPages;
  const fallbackSize = firstPage.getViewport({ scale: 1 });
  const { pending, dismiss } = useDomSelectionAction(sheets, onSelectionChange !== undefined, readPdfSelection);

  useEffect(() => {
    onSelectionChange?.(pending === null ? null : { ...pending, clear: dismiss });
  }, [dismiss, onSelectionChange, pending]);
  useEffect(() => () => selectionReporter.current?.(null), []);

  useEffect(() => {
    const pages = sheets.current;
    if (pages === null || !hasWidth) return;
    const observer = new IntersectionObserver(entries => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset.ncPdfSheet);
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
    }, { root: scrollport.current, rootMargin: '100% 0px' });
    for (const sheet of pages.children) observer.observe(sheet);
    return () => observer.disconnect();
  }, [count, hasWidth, setVisible]);

  const scrollToPage = useCallback((page: number, offset: number) => {
    const paper = sheets.current?.children.item(page - 1) as HTMLElement | null | undefined;
    const viewport = scrollport.current;
    if (paper && viewport) {
      viewport.scrollTop = paper.offsetTop + paper.offsetHeight * offset;
      // A page near the end may not be able to reach the top of the viewport.
      programmaticTop.current = viewport.scrollTop;
    }
    position.current = { page, offset };
    setCurrent(page);
  }, [setCurrent]);

  useLayoutEffect(() => {
    const page = Math.min(position.current.page, count);
    const offset = page === position.current.page ? position.current.offset : 0;
    scrollToPage(page, offset);
  }, [count, document, fitWidth, scrollToPage, zoom]);

  function recordScroll() {
    const viewport = scrollport.current;
    const pages = sheets.current?.children;
    if (viewport === null || pages === undefined) return;
    const top = viewport.scrollTop;
    if (top === programmaticTop.current) return;
    programmaticTop.current = null;
    let start = 0;
    let end = pages.length - 1;
    while (start < end) {
      const middle = Math.ceil((start + end) / 2);
      if ((pages[middle] as HTMLElement).offsetTop <= top + 1) start = middle;
      else end = middle - 1;
    }
    const nearBottom = top > 0 && top + viewport.clientHeight >= viewport.scrollHeight - 1;
    const paper = pages[nearBottom ? pages.length - 1 : start] as HTMLElement;
    const page = Number(paper.dataset.ncPdfSheet);
    position.current = { page, offset: Math.max(0, (top - paper.offsetTop) / Math.max(1, paper.offsetHeight)) };
    setCurrent(page);
  }

  function jump(value: string) {
    const requested = Number.parseInt(value, 10);
    if (Number.isNaN(requested)) return;
    scrollToPage(Math.max(1, Math.min(count, requested)), 0);
  }

  return <div className={styles.reader}>
    <div className={styles.toolbar} role="group" aria-label="PDF controls">
      <div className={styles.controls}>
        <input aria-label="Page number" className={styles.pageInput} inputMode="numeric" value={draft ?? current}
          onChange={event => setDraft(event.currentTarget.value)} onBlur={() => setDraft(null)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              jump(event.currentTarget.value);
              setDraft(null);
              event.currentTarget.blur();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setDraft(null);
              event.currentTarget.blur();
            }
          }} />
        <span aria-label={`${count} pages`}>/ {count}</span>
      </div>
      <div className={styles.controls}>
        <IconButton label="Zoom out" variant="ghost" size="sm" icon={<Icon name="minus" size="sm" />}
          disabled={zoom === MIN_ZOOM} onClick={() => setZoom(value => value - ZOOM_STEP)} />
        <Button label="Fit width" variant="ghost" size="sm" title="Fit width" onClick={() => setZoom(100)}>
          {zoom === 100 ? 'Fit width' : `${zoom}%`}
        </Button>
        <IconButton label="Zoom in" variant="ghost" size="sm" icon={<Icon name="plus" size="sm" />}
          disabled={zoom === MAX_ZOOM} onClick={() => setZoom(value => value + ZOOM_STEP)} />
      </div>
      <PdfFileActions url={url} downloadUrl={downloadUrl} />
    </div>
    <div className={styles.scrollport} ref={scrollport} role="region" aria-label={title} onScroll={recordScroll}
      /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard readers need a tab stop to scroll the PDF. */
      tabIndex={0}>
      <div className={styles.sheets} ref={sheets}>
        {Array.from({ length: count }, (_, index) => <PdfPage key={index} document={document} number={index + 1}
          initialPage={index === 0 ? firstPage : undefined} fallbackSize={fallbackSize} width={fitWidth * zoom / 100}
          visible={visible.has(index + 1)} selectable />)}
      </div>
    </div>
  </div>;
}

function readPdfSelection(container: HTMLElement): Omit<PdfSelection, 'clear'> | null {
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = pageOf(range.startContainer);
  const end = pageOf(range.endContainer);
  if (start === null || end === null || !container.contains(start) || !container.contains(end)) return null;
  const text = selection.toString().trim();
  return text === '' ? null : { text, page: Number(start.dataset.ncPdfPage), rect: range.getBoundingClientRect() };
}

function pageOf(node: Node): HTMLElement | null {
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-nc-pdf-page]') ?? null;
}
