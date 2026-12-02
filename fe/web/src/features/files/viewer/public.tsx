import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

import type { LineRange } from '../../../../../core/domain/markdown-line-target.ts';
import { WorkspaceFileView, type WorkspaceFileViewProps } from '../../../systems/fs-viewers/public.tsx';
import { LayerDepthProvider, useLayerDismissal } from '../../../ui/layer/public.tsx';
import styles from './workspace-file-overlay.module.css';

export function WorkspaceFileOverlay({
  path, line, endLine, openRequest, restoreScroll, silent = false, wide, onClose, hasBackFocus, renderMarkdown, ...view
}: Omit<WorkspaceFileViewProps, 'mode' | 'live' | 'resolveImagePath'> & Readonly<{
  silent?: boolean;
  wide: boolean;
  onClose: () => void;
  hasBackFocus?: () => boolean;
}>) {
  const layerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!silent) layerRef.current?.focus({ preventScroll: true });
  }, [path, line, endLine, silent, openRequest]);

  useLayerDismissal({
    isActive: true,
    onDismiss: onClose,
    getContainer: () => layerRef.current,
    isPresent: () => document.activeElement === document.body
      || layerRef.current?.contains(document.activeElement) === true
      || hasBackFocus?.() === true,
  });

  return <LayerDepthProvider>
    <div
      ref={layerRef}
      className={wide ? `${styles.layer} ${styles.wide}` : styles.layer}
      data-nc-workspace-file-overlay=""
      data-nc-escape-layer=""
      role="region"
      aria-label={`File ${path}`}
      tabIndex={-1}
    >
      <WorkspaceFileView {...view} path={path} line={line} endLine={endLine} openRequest={openRequest}
        restoreScroll={restoreScroll} live resolveImagePath
        renderMarkdown={renderMarkdown === undefined ? undefined : args => (
          <MarkdownScrollTarget layerRef={layerRef} text={args.text} highlightLines={args.highlightLines}
            openRequest={openRequest} restoreScroll={restoreScroll}>
            {renderMarkdown(args)}
          </MarkdownScrollTarget>
        )} />
    </div>
  </LayerDepthProvider>;
}

function MarkdownScrollTarget({ layerRef, text, highlightLines, openRequest, restoreScroll, children }: Readonly<{
  layerRef: RefObject<HTMLDivElement | null>;
  text: string;
  highlightLines?: LineRange;
  openRequest?: number;
  restoreScroll?: boolean;
  children: ReactNode;
}>) {
  useLayoutEffect(() => {
    const container = layerRef.current;
    if (container === null || restoreScroll || highlightLines === undefined) return;
    const target = container.querySelector<HTMLElement>('[data-nc-markdown-highlight]');
    if (target === null) return;
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const offset = targetRect.height < container.clientHeight ? (container.clientHeight - targetRect.height) / 2 : 24;
    container.scrollTop = Math.max(0, container.scrollTop + targetRect.top - containerRect.top - offset);
  }, [layerRef, highlightLines, openRequest, text, restoreScroll]);

  // File watches can update the text while reading. Only a navigation starts a new cue.
  useLayoutEffect(() => {
    const container = layerRef.current;
    if (container === null || restoreScroll || highlightLines === undefined) return;
    const target = container.querySelector<HTMLElement>('[data-nc-markdown-highlight]');
    if (target === null) return;
    container.setAttribute('data-nc-markdown-arrival', '');
    const clear = () => container.removeAttribute('data-nc-markdown-arrival');
    const cue = target.getAnimations?.()[0];
    if (cue === undefined) { clear(); return; }
    cue.onfinish = clear;
    cue.oncancel = clear;
    return () => {
      cue.onfinish = null;
      cue.oncancel = null;
      clear();
    };
  }, [layerRef, highlightLines, openRequest, restoreScroll]);

  return children;
}
