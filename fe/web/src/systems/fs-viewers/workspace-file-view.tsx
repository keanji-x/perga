import { useLayoutEffect, useMemo, type ReactNode } from 'react';

import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import type { LineRange } from '../../../../core/domain/markdown-line-target.ts';
import { fileParentDirectory } from '../../../../core/domain/report-file.ts';
import { ReadOnlyCode } from '../../ui/code/public.tsx';
import { usePortalLightbox } from '../../ui/lightbox/public.tsx';
import { LoadingStatus } from '../../ui/loading-status/public.tsx';
import { useState } from '../../ui/state/public.ts';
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
  onReadyChange?: (ready: boolean) => void;
  renderMarkdown?: (args: Readonly<{ text: string; basePath: string; highlightLines?: LineRange }>) => ReactNode;
}>;

/** Renders a file through the supplied port and releases its read and watch on unmount. */
export function WorkspaceFileView({
  path, files, mode = 'full', live, resolveImagePath, line, endLine, openRequest, restoreScroll,
  initialSourceMode, onSourceModeChange, onOpened, onReadyChange, renderMarkdown,
}: WorkspaceFileViewProps) {
  const full = mode === 'full';
  const resource = useFileResource(path, files, { renderPage: full, live, resolveImagePath, onOpened });
  const highlightLines = useMemo(() => line === undefined ? undefined : { start: line, end: endLine ?? line }, [line, endLine]);
  const ready = resource.kind !== 'loading' && resource.kind !== 'error';
  useLayoutEffect(() => { onReadyChange?.(ready); }, [onReadyChange, ready]);

  const jumpKey = JSON.stringify([path, line, endLine, openRequest]);
  const [markdownSourceKey, setMarkdownSourceKey] = useState<string | null>(() => initialSourceMode === true ? jumpKey : null);
  const markdown = resource.kind === 'loaded' && resource.format === 'markdown' ? renderMarkdown : undefined;
  const canToggleMarkdown = full && markdown !== undefined && highlightLines !== undefined;
  const showMarkdownSource = canToggleMarkdown && markdownSourceKey === jumpKey;
  const showMarkdown = markdown !== undefined && !showMarkdownSource;
  const markdownToggle = canToggleMarkdown && <ViewToggle label="Markdown view" previewLabel="Preview"
    sourceMode={showMarkdownSource} className={showMarkdown ? styles.markdownViews : undefined}
    onChange={sourceMode => {
      setMarkdownSourceKey(sourceMode ? jumpKey : null);
      onSourceModeChange?.(sourceMode);
    }} />;

  const layout = full ? `${styles.body} ${showMarkdown ? styles.bodyProse : ''}` : styles.preview;
  return <div className={layout}
    data-nc-workspace-file-ready={ready ? '' : undefined}
    data-nc-workspace-file-line-jump={full && !showMarkdown && highlightLines !== undefined ? '' : undefined}>
    {resource.kind === 'loading' && (full
      ? <p className={styles.state} role="status">Loading file…</p>
      : <LoadingStatus>Loading file…</LoadingStatus>)}
    {resource.kind === 'error' && <div className={styles.error}>
      <FileReadError failure={resource.failure} resource={full ? resource.resource : 'file'} onRetry={resource.retry} />
    </div>}
    {resource.kind === 'image' && (full
      ? <InspectableImage image={resource} />
      : <img className={styles.previewImage} src={resource.url} alt={resource.path}
        onLoad={resource.onLoad} onError={resource.onError} />)}
    {resource.kind === 'html' && <HtmlFileView key={jumpKey} page={resource} highlightLines={highlightLines}
      restoreScroll={restoreScroll} initialSourceMode={initialSourceMode} onSourceModeChange={onSourceModeChange} />}
    {resource.kind === 'loaded' && <div className={showMarkdown ? styles.markdown : styles.sourceWrap}>
      {markdownToggle}
      {resource.truncated && <p className={styles.notice}>Showing the first 2 MiB of this file.</p>}
      {showMarkdown
        ? markdown({ text: resource.text, basePath: fileParentDirectory(resource.path) ?? '', highlightLines })
        : <div data-nc-workspace-file-source=""><ReadOnlyCode text={resource.text}
          source={{ kind: 'filename', value: full ? resource.path : path }} scrollHighlight={!restoreScroll}
          highlightLines={highlightLines} highlightRequest={openRequest} wrapLines={showMarkdownSource} /></div>}
    </div>}
  </div>;
}

function ViewToggle({ label, previewLabel, sourceMode, className, onChange }: Readonly<{
  label: string;
  previewLabel: string;
  sourceMode: boolean;
  className?: string;
  onChange: (sourceMode: boolean) => void;
}>) {
  return <div className={className === undefined ? styles.views : `${styles.views} ${className}`} role="group" aria-label={label}>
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

function HtmlFileView({ page, highlightLines, restoreScroll, initialSourceMode, onSourceModeChange }: Readonly<{
  page: Extract<FileResource, { kind: 'html' }>;
  highlightLines?: LineRange;
  restoreScroll?: boolean;
  initialSourceMode?: boolean;
  onSourceModeChange?: (sourceMode: boolean) => void;
}>) {
  const [sourceMode, setSourceMode] = useState(initialSourceMode ?? highlightLines !== undefined);
  return <div className={styles.pageWrap}>
    <ViewToggle label="Page view" previewLabel="Page" sourceMode={sourceMode} onChange={next => {
      setSourceMode(next);
      onSourceModeChange?.(next);
    }} />
    {sourceMode
      ? <div className={styles.pageSource} data-nc-workspace-file-source=""><ReadOnlyCode
        text={page.text} source={{ kind: 'filename', value: page.path }} highlightLines={highlightLines}
        scrollHighlight={!restoreScroll} /></div>
      : <iframe className={styles.htmlPage} src={page.url} title={page.path} sandbox="allow-scripts"
        referrerPolicy="no-referrer" loading="lazy" />}
  </div>;
}
