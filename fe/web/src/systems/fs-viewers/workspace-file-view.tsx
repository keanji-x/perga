import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';

import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import type { LineRange } from '../../../../core/domain/markdown-line-target.ts';
import { compactRefQuote, type FilePergaRef } from '../../../../core/domain/perga-ref.ts';
import { fileParentDirectory } from '../../../../core/domain/report-file.ts';
import { ButtonLink } from '../../ui/button/public.tsx';
import { ReadOnlyCode, type ReadOnlyCodeSelection } from '../../ui/code/public.tsx';
import { usePortalLightbox } from '../../ui/lightbox/public.tsx';
import { LoadingStatus } from '../../ui/loading-status/public.tsx';
import { PdfViewer, type PdfSelection } from '../../ui/pdf/public.tsx';
import { SelectionActionPopover } from '../../ui/selection-action/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useCoarsePointer, useCompactViewport } from '../../ui/viewport/public.ts';
import { useFileCopyAction } from './file-copy.tsx';
import { useFileResource, type FileResource } from './file-resource.ts';
import { FileReadError } from './read-error.tsx';
import styles from './workspace-file-view.module.css';

export type WorkspaceFileViewProps = Readonly<{
  path: string;
  files: WorkspaceFilePort;
  mode?: 'full' | 'preview';
  live?: boolean;
  resolveImagePath?: boolean;
  line?: number;
  endLine?: number;
  openRequest?: number;
  restoreScroll?: boolean;
  initialSourceMode?: boolean;
  onSourceModeChange?: (sourceMode: boolean) => void;
  onOpened?: (path: string) => void;
  onQuoteSelection?: (ref: FilePergaRef) => void;
  renderMarkdown?: (args: Readonly<{ text: string; basePath: string; highlightLines?: LineRange }>) => ReactNode;
}>;

/** Renders a file through the supplied port and releases its read and watch on unmount. */
export function WorkspaceFileView({
  path, files, mode = 'full', live, resolveImagePath, line, endLine, openRequest, restoreScroll,
  initialSourceMode, onSourceModeChange, onOpened, onQuoteSelection, renderMarkdown,
}: WorkspaceFileViewProps) {
  const full = mode === 'full';
  const compactViewport = useCompactViewport();
  const coarsePointer = useCoarsePointer();
  const resource = useFileResource(path, files, { renderPage: full, live, resolveImagePath, onOpened });
  const copyAction = useFileCopyAction(full && (resource.kind === 'loaded' || resource.kind === 'html') ? resource : null, files);
  const highlightLines = useMemo(() => line === undefined ? undefined : { start: line, end: endLine ?? line }, [line, endLine]);
  const ready = resource.kind !== 'loading' && resource.kind !== 'error' && (resource.kind !== 'pdf' || resource.ready);

  const jumpKey = JSON.stringify([path, line, endLine, openRequest]);
  const [markdownSourceKey, setMarkdownSourceKey] = useState<string | null>(() => initialSourceMode === true ? jumpKey : null);
  const markdown = resource.kind === 'loaded' && resource.format === 'markdown' ? renderMarkdown : undefined;
  const canToggleMarkdown = full && markdown !== undefined && highlightLines !== undefined;
  const showMarkdownSource = canToggleMarkdown && markdownSourceKey === jumpKey;
  const showMarkdown = markdown !== undefined && !showMarkdownSource;
  const resolvedPath = resource.kind === 'loaded' ? resource.path : path;
  const canQuoteCode = full && !compactViewport && !coarsePointer && onQuoteSelection !== undefined && !showMarkdown;
  const [codeSelection, setCodeSelection] = useState<ReadOnlyCodeSelection | null>(null);
  const codeSelectionRef = useRef<ReadOnlyCodeSelection | null>(null);
  codeSelectionRef.current = codeSelection;
  useEffect(() => {
    setCodeSelection(null);
  }, [path, showMarkdown, canQuoteCode, setCodeSelection]);
  const handleCodeSelection = useCallback((selection: ReadOnlyCodeSelection | null) => {
    setCodeSelection(selection);
  }, [setCodeSelection]);
  const dismissCodeSelection = useCallback(() => {
    const current = codeSelectionRef.current;
    codeSelectionRef.current = null;
    current?.clear();
    setCodeSelection(null);
  }, [setCodeSelection]);
  const activeCodeSelection = canQuoteCode ? codeSelection : null;
  const codeLineMeta = activeCodeSelection === null
    ? undefined
    : activeCodeSelection.endLine > activeCodeSelection.line
      ? `L${activeCodeSelection.line}–${activeCodeSelection.endLine}`
      : `L${activeCodeSelection.line}`;
  const markdownToggle = canToggleMarkdown && <ViewToggle label="Markdown view" previewLabel="Preview"
    sourceMode={showMarkdownSource}
    onChange={sourceMode => {
      setMarkdownSourceKey(sourceMode ? jumpKey : null);
      onSourceModeChange?.(sourceMode);
    }} />;

  const layout = full ? `${styles.body} ${showMarkdown ? styles.bodyProse : ''}` : styles.preview;
  return <div className={layout}
    data-nc-workspace-file-ready={ready ? '' : undefined}
    data-nc-workspace-file-pdf={full && resource.kind === 'pdf' ? '' : undefined}
    data-nc-workspace-file-line-jump={full && !showMarkdown && highlightLines !== undefined ? '' : undefined}>
    {resource.kind === 'loading' && (full
      ? <p className={styles.state} role="status">Loading file…</p>
      : <LoadingStatus>Loading file…</LoadingStatus>)}
    {resource.kind === 'error' && <div className={styles.error}>
      <FileReadError failure={resource.failure} resource={full || resource.resource === 'pdf' ? resource.resource : 'file'}
        onRetry={resource.retry} />
    </div>}
    {resource.kind === 'image' && (full
      ? <InspectableImage image={resource} />
      : <img className={styles.previewImage} src={resource.url} alt={resource.path}
        onLoad={resource.onLoad} onError={resource.onError} />)}
    {resource.kind === 'pdf' && <WorkspacePdf key={resource.path} pdf={resource} mode={mode}
      onQuoteSelection={full && !compactViewport && !coarsePointer ? onQuoteSelection : undefined} />}
    {resource.kind === 'binary' && <div className={styles.binary}>
      {full && <p className={styles.notice}>{resource.path}</p>}
      <p className={styles.notice}>Binary file cannot be previewed.</p>
      <ButtonLink variant="secondary" size="sm" href={resource.downloadUrl} download>Download</ButtonLink>
    </div>}
    {resource.kind === 'html' && <HtmlFileView key={jumpKey} page={resource} copyAction={copyAction} highlightLines={highlightLines}
      restoreScroll={restoreScroll} initialSourceMode={initialSourceMode} onSourceModeChange={onSourceModeChange} />}
    {resource.kind === 'loaded' && <div className={showMarkdown ? styles.markdown : styles.sourceWrap}>
      {showMarkdown && full
        ? <div className={styles.markdownViews}>{markdownToggle}{copyAction}</div>
        : markdownToggle}
      {resource.truncated && <p className={styles.notice}>Showing part of this file.</p>}
      {showMarkdown
        ? markdown({ text: resource.text, basePath: fileParentDirectory(resource.path) ?? '', highlightLines })
        : <div data-nc-workspace-file-source=""><ReadOnlyCode text={resource.text} copyAction={copyAction}
          source={{ kind: 'filename', value: full ? resource.path : path }} scrollHighlight={!restoreScroll}
          highlightLines={highlightLines} highlightRequest={openRequest} wrapLines={showMarkdownSource}
          onSelectionChange={canQuoteCode ? handleCodeSelection : undefined} /></div>}
    </div>}
    {activeCodeSelection !== null && onQuoteSelection !== undefined && (
      <SelectionActionPopover
        rect={activeCodeSelection.rect}
        label="Comment"
        meta={codeLineMeta}
        onDismiss={dismissCodeSelection}
        onAction={() => {
          const quoted: FilePergaRef = {
            kind: 'file',
            path: resolvedPath,
            line: activeCodeSelection.line,
            endLine: activeCodeSelection.endLine,
            quote: compactRefQuote(activeCodeSelection.text),
          };
          dismissCodeSelection();
          onQuoteSelection(quoted);
        }}
      />
    )}
  </div>;
}

function WorkspacePdf({ pdf, mode, onQuoteSelection }: Readonly<{
  pdf: Extract<FileResource, { kind: 'pdf' }>;
  mode: 'full' | 'preview';
  onQuoteSelection?: (ref: FilePergaRef) => void;
}>) {
  const [selection, setSelection] = useState<PdfSelection | null>(null);
  return <div className={mode === 'full' ? styles.pdfWrap : undefined}>
    <PdfViewer url={pdf.url} downloadUrl={pdf.downloadUrl} title={pdf.path} mode={mode}
      onLoad={pdf.onLoad} onError={pdf.onError} onSelectionChange={onQuoteSelection === undefined ? undefined : setSelection} />
    {selection !== null && onQuoteSelection !== undefined && <SelectionActionPopover
      rect={selection.rect} label="Comment" meta={`p.${selection.page}`} onDismiss={selection.clear}
      onAction={() => {
        selection.clear();
        onQuoteSelection({ kind: 'file', path: pdf.path, quote: compactRefQuote(selection.text) });
      }} />}
  </div>;
}

function ViewToggle({ label, previewLabel, sourceMode, onChange }: Readonly<{
  label: string;
  previewLabel: string;
  sourceMode: boolean;
  onChange: (sourceMode: boolean) => void;
}>) {
  return <div className={styles.views} role="group" aria-label={label}>
    <button type="button" className={styles.view} aria-pressed={!sourceMode} onClick={() => onChange(false)}>{previewLabel}</button>
    <button type="button" className={styles.view} aria-pressed={sourceMode} onClick={() => onChange(true)}>Source</button>
  </div>;
}

function InspectableImage({ image }: Readonly<{ image: Extract<FileResource, { kind: 'image' }> }>) {
  const media = useMemo(() => [{ src: image.url, alt: image.path }], [image.url, image.path]);
  const lightbox = usePortalLightbox(media);
  const name = image.path.slice(image.path.lastIndexOf('/') + 1);
  return <figure className={styles.imageWrap}>
    <button type="button" className={styles.imageButton} aria-haspopup="dialog" aria-label={`Inspect ${name}`}
      onClick={event => lightbox.open(0, event.currentTarget)}>
      <img className={styles.image} src={image.url} alt={image.path} onLoad={image.onLoad} onError={() => {
        lightbox.close();
        image.onError();
      }} />
    </button>
    {lightbox.portal}
  </figure>;
}

function HtmlFileView({ page, copyAction, highlightLines, restoreScroll, initialSourceMode, onSourceModeChange }: Readonly<{
  page: Extract<FileResource, { kind: 'html' }>;
  copyAction: ReactNode;
  highlightLines?: LineRange;
  restoreScroll?: boolean;
  initialSourceMode?: boolean;
  onSourceModeChange?: (sourceMode: boolean) => void;
}>) {
  const [sourceMode, setSourceMode] = useState(initialSourceMode ?? highlightLines !== undefined);
  return <div className={styles.pageWrap}>
    <div className={styles.pageViews}>
      <ViewToggle label="Page view" previewLabel="Page" sourceMode={sourceMode} onChange={next => {
        setSourceMode(next);
        onSourceModeChange?.(next);
      }} />
      {!sourceMode && copyAction}
    </div>
    {sourceMode
      ? <div className={styles.pageSource} data-nc-workspace-file-source=""><ReadOnlyCode
        text={page.text} copyAction={copyAction} source={{ kind: 'filename', value: page.path }} highlightLines={highlightLines}
        scrollHighlight={!restoreScroll} /></div>
      : <iframe className={styles.htmlPage} src={page.url} title={page.path} sandbox="allow-scripts"
        referrerPolicy="no-referrer" loading="lazy" />}
  </div>;
}
