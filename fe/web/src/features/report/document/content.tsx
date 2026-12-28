import { cloneElement, isValidElement, useMemo, type ReactNode } from 'react';
import { prepareProse, preparePreviewProse, type PreparedProse, type PreviewReferenceContext } from './preparation.ts';
import { selectMarkdownBlocksForLineRange, type LineRange } from '../../../../../core/domain/markdown-line-target.ts';
import type { ReportLinkTarget, SessionLinkTarget } from '../../../../../core/domain/report.ts';
import { parsePergaRef } from '../../../../../core/domain/perga-ref.ts';
import { parseReportFileLink, reportFileNavigationPath, type ReportFileLinkTarget } from '../../../../../core/domain/report-file.ts';
import { type ReportSourceLinkTarget } from '../../../../../core/domain/report-source.ts';
import { parseReportValueLink } from '../../../../../core/domain/report-value.ts';
import type { TemplateViewsProjection, TemplateViewsState } from '../../../../../core/domain/report-widget.ts';
import { reportTextReferences, qualifiedReportInlineReference, type ReferenceRepository } from '../../../../../core/domain/report-references.ts';
import { isImagePath, useFileResource } from '../../../systems/fs-viewers/public.tsx';
import type { WorkspaceFilePort } from '../../../../../core/domain/fs.ts';
import { Prose, proseClasses, type ProseDensity } from '../../../ui/prose/public.tsx';
import { MarkdownBlocks } from '../../../ui/markdown/public.tsx';
import { ReportLinkPreview, ReportSourceLinkPreview, externalPreviewUrl, type ReportLinkPreviewResources, type PreviewDestination } from '../link-preview/public.tsx';
import type { ReportSourceInsertion } from '../source/placement.ts';
import { LiveValue } from './live-value.tsx';
import styles from './document.module.css';

type ProseOptions = Omit<ReportTextContext, 'referenceRepository'> & Readonly<{
  referenceRepository?: ReferenceRepository | null;
  density?: ProseDensity;
}>;

/** Standalone reports/previews use the same preparation without retaining navigation capabilities. */
export function ProseBlock({ markdown, blockId, ...options }: ProseOptions & Readonly<{
  markdown: string; blockId: string | null;
}>) {
  const prepared = useMemo(() => prepareProse(markdown, blockId), [markdown, blockId]);
  return <PreparedProseBlock prepared={prepared} density="document" {...options} />;
}

function PreviewProse({ markdown, referenceContext, ...options }: ProseOptions & Readonly<{
  markdown: string; referenceContext: PreviewReferenceContext;
}>) {
  const prepared = useMemo(() => preparePreviewProse(markdown, referenceContext), [markdown, referenceContext]);
  return <PreparedProseBlock density="compact" {...options} prepared={prepared.prose}
    referenceRepository={prepared.referenceRepository} codePreviews={false} />;
}

/** The rendered half consumes prepared syntax; admission and live callbacks remain current. */
export function PreparedProseBlock({
  prepared, trackId, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenSourceLink, fileRoot, fileBasePath, linkPreview,
  referenceRepository = null, density, destinationMode = 'interactive', sourceInsertion, highlightLines, templateViews, codePreviews,
  sectionHeading = false,
}: ProseOptions & Readonly<{
  prepared: PreparedProse; sourceInsertion?: ReportSourceInsertion; highlightLines?: LineRange; codePreviews?: boolean;
  sectionHeading?: boolean;
}>) {
  const { result } = prepared;
  const highlightStart = highlightLines?.start;
  const highlightEnd = highlightLines?.end;
  const highlightSelection = useMemo(() => {
    if (result.status !== 'ready' || highlightStart === undefined || highlightEnd === undefined) return null;
    const selection = selectMarkdownBlocksForLineRange(
      prepared.source,
      result.ast.children,
      { start: highlightStart, end: highlightEnd },
      result.ast.sourceLines.length,
    );
    return selection.blocks.size > 0 || selection.listItems.size > 0 ? selection : null;
  }, [prepared.source, result, highlightStart, highlightEnd]);

  const prose = (content: ReactNode) => density === undefined ? content : <Prose density={density}>{content}</Prose>;
  if (result.status === 'failed') return prose(<><pre className={proseClasses.raw}>{prepared.source}</pre>{sourceInsertion?.content}</>);
  const { ast, headingIds } = result;
  if (ast.children.length === 0) return sourceInsertion?.content ?? null;
  const context: ReportTextContext = { trackId, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenSourceLink, fileRoot, fileBasePath,
    linkPreview, referenceRepository, destinationMode, templateViews };
  const last = ast.children.length - 1;
  const selected = Math.min(sourceInsertion?.position?.markdownBlock ?? last, last);
  const needsBlockDecorator = onOpenSourceLink !== undefined || highlightSelection !== null;
  const rendered = <MarkdownBlocks
    blocks={ast.children}
    decorateBlock={!needsBlockDecorator ? undefined : (content, index) => {
      const highlighted = highlightSelection?.blocks.has(index) === true;
      let anchor = content;
      if (isValidElement<{ 'data-nc-report-markdown-block'?: number; 'data-nc-markdown-highlight'?: string }>(content)
        && typeof content.type === 'string') {
        anchor = cloneElement(content, {
          'data-nc-report-markdown-block': onOpenSourceLink === undefined ? undefined : index,
          'data-nc-markdown-highlight': highlighted ? '' : undefined,
        });
      } else if (highlighted) {
        anchor = <div data-nc-markdown-highlight="">{content}</div>;
      }
      return index === selected && sourceInsertion !== undefined ? <>{anchor}{sourceInsertion.content}</> : anchor;
    }}
    decorateListItem={highlightSelection === null || highlightSelection.listItems.size === 0 ? undefined : (content, blockIndex, itemIndex) => {
      if (!highlightSelection.listItems.get(blockIndex)?.has(itemIndex)) return content;
      if (isValidElement<{ 'data-nc-markdown-highlight'?: string }>(content)) {
        return cloneElement(content, { 'data-nc-markdown-highlight': '' });
      }
      return content;
    }}
    presentation={{
      classes: proseClasses,
      codePreviews: destinationMode !== 'inert' && codePreviews !== false,
      heading: (depth, offset, children) => {
        const id = destinationMode === 'inert' ? undefined : headingIds.get(offset);
        return depth === 1
          ? <h2 className={density === 'compact' ? proseClasses.section : `${proseClasses.chapter} ${styles.h1}`} id={id}
              data-nc-report-section-heading={sectionHeading ? '' : undefined}>
              <span className={styles.headingText}>{children}</span>
            </h2>
          : <h3 className={density === 'compact' ? proseClasses.minor : proseClasses.section} id={id}>{children}</h3>;
      },
      text: (value, inLink) => inLink ? value : <PlainReportText text={value} context={context} />,
      inlineCode: (value, inLink, body) => {
        const destination = inLink ? null : qualifiedReportInlineReference(value);
        return destination === null ? body : <Destination destination={destination} label={value} body={body} context={context} />;
      },
      link: (destination, label, body) => <Destination destination={destination} label={label} body={body} context={context} />,
      image: (destination, alt, inLink) => <ReportImage destination={destination} alt={alt} context={{ ...context, inLink }} />,
    }}
  />;
  return prose(rendered);
}

export type ReportTextContext = Readonly<{
  destinationMode?: 'interactive' | 'inert';
  trackId?: string;
  referenceRepository: ReferenceRepository | null;
  onOpenLink?: (target: ReportLinkTarget) => void;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
  onOpenFileLink?: (target: ReportFileLinkTarget) => void;
  onOpenSourceLink?: (target: ReportSourceLinkTarget) => void;
  fileRoot?: string;
  fileBasePath?: string;
  linkPreview?: ReportLinkPreviewResources;
  templateViews?: TemplateViewsProjection | TemplateViewsState;
}>;

type BlockContext = ReportTextContext & Readonly<{
  inLink?: boolean;
}>;

/** Table scalars stay literal; only recognized references acquire navigation. */
export function PlainReportText({ text, context }: { text: string; context: ReportTextContext }) {
  return <>{reportTextReferences(text, context.referenceRepository).map((part, index) =>
    part.destination === null ? part.text : <Destination key={index} destination={part.destination} label={part.text} body={part.text} context={context} />
  )}</>;
}

function ReportImage({ destination, alt, context }: { destination: string; alt: string; context: BlockContext }) {
  const label = alt || 'Image';
  const body = <span className={styles.imageAlt}>{label}</span>;
  if (context.destinationMode === 'inert') return body;
  const target = parseReportFileLink(destination);
  const path = target !== null && context.fileRoot !== undefined
    ? reportFileNavigationPath(context.fileRoot, target.path, context.fileBasePath) : null;
  if (path !== null && isImagePath(path) && context.linkPreview !== undefined) {
    return <WorkspaceImage key={`${context.linkPreview.trackId}:${path}`} path={path} label={label}
      files={context.linkPreview.files} context={context} />;
  }
  if (externalPreviewUrl(destination) !== null) {
    return context.inLink ? body : <Destination destination={destination} label={label} body={body} image context={context} />;
  }
  return <UnavailableImage label={label} />;
}

function UnavailableImage({ label }: { label: string }) {
  return <span className={styles.imageAlt}>{label} — Image unavailable</span>;
}

function WorkspaceImage({ path, label, files, context }: {
  path: string; label: string; files: WorkspaceFilePort; context: BlockContext;
}) {
  const resource = useFileResource(path, files);
  if (resource.kind === 'error') return <UnavailableImage label={label} />;
  if (resource.kind !== 'image') return <span className={styles.imageAlt}>{label}</span>;
  const image = <img className={styles.image} src={resource.url} alt={label} loading="lazy"
    onLoad={resource.onLoad} onError={resource.onError} />;
  if (context.inLink) return image;
  const caption = label !== '' && label !== 'Image'
    ? <span className={styles.figcaption} aria-hidden="true">{label}</span>
    : null;
  if (context.onOpenFileLink !== undefined) {
    return (
      <span className={styles.figure}>
        <button type="button" className={styles.imageButton} title={path}
          onClick={() => context.onOpenFileLink?.({ path })}>{image}</button>
        {caption}
      </span>
    );
  }
  return (
    <span className={styles.figure}>
      <Destination destination={path} label={label} body={image} image context={{ ...context, fileBasePath: '' }} />
      {caption}
    </span>
  );
}

/** Narrow link capability for app composition; all admission remains in Destination. */
export function ReportTextLink({ href, children, label, ...context }: ReportTextContext & Readonly<{
  href: string; children: ReactNode; label: string;
}>) {
  return <Destination destination={href} label={label} body={children} context={context} />;
}

function Destination({ destination, label, body, image = false, context }: {
  destination: string; label: string; body: ReactNode; image?: boolean; context: ReportTextContext;
}) {
  if (context.destinationMode === 'inert') return body;
  const { templateViews, ...previewContext } = context;
  const valueTarget = image ? null : parseReportValueLink(destination);
  if (valueTarget !== null) return <LiveValue target={valueTarget} label={label} body={body} templateViews={templateViews} />;

  const { onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenSourceLink, fileRoot, fileBasePath, linkPreview } = previewContext;
  const renderMarkdown = (destination: PreviewDestination, text: string, basePath?: string) => <PreviewProse
    markdown={text} {...previewContext} referenceContext={destination.kind === 'reference' ? linkPreview?.report ?? null : 'self'}
    fileBasePath={basePath ?? fileBasePath} />;
  const wrap = (destination: PreviewDestination, trigger: (activate: () => void, dismiss: () => void) => ReactNode, onOpen?: () => void, actionLabel?: string) => (
    <ReportLinkPreview destination={destination} resources={linkPreview} label={label}
      trigger={trigger} onOpen={onOpen} actionLabel={actionLabel} renderMarkdown={(text, basePath) => renderMarkdown(destination, text, basePath)} />
  );
  const ref = parsePergaRef(destination);
  if (ref !== null) {
    if (ref.kind === 'report' && !image) {
      const trackId = ref.trackId ?? context.trackId ?? linkPreview?.trackId;
      if (trackId !== undefined && (onOpenLink !== undefined || linkPreview !== undefined)) {
        const target: ReportLinkTarget = { trackId, blockId: ref.blockId ?? null };
        const open = onOpenLink === undefined ? undefined : () => onOpenLink(target);
        return wrap({ kind: 'reference', destination, target },
          (activate, dismiss) => <button type="button" className={styles.link} data-nc-ref-kind="report" onClick={open === undefined ? activate : () => { dismiss(); open(); }}>{body}</button>, open);
      }
    } else if (ref.kind === 'session' && !image && (onOpenSessionLink !== undefined || linkPreview !== undefined)) {
      const target: SessionLinkTarget = { sessionId: ref.sessionId };
      const open = onOpenSessionLink === undefined ? undefined : () => onOpenSessionLink(target);
      return wrap({ kind: 'session', destination, target },
        (activate, dismiss) => <button type="button" className={styles.link} data-nc-ref-kind="session" onClick={open === undefined ? activate : () => { dismiss(); open(); }}>{body}</button>,
        open, 'Open conversation');
    } else if (ref.kind === 'source' && !image) {
      const sourceTarget: ReportSourceLinkTarget = {
        destination: ref.destination,
        sourceId: ref.sourceId,
        quoteId: ref.quoteId ?? null,
      };
      return <ReportSourceLinkPreview target={sourceTarget} label={label} resources={linkPreview}
        onOpen={onOpenSourceLink}>{body}</ReportSourceLinkPreview>;
    } else if (ref.kind === 'entity' && !image) {
      return <span className={styles.entityRef} data-nc-ref-kind="entity" data-nc-entity-id={ref.id} title={ref.id}>{body}</span>;
    } else if (ref.kind === 'file') {
      const path = fileRoot !== undefined ? reportFileNavigationPath(fileRoot, ref.path, fileBasePath) : null;
      if (path !== null && (onOpenFileLink !== undefined || linkPreview !== undefined)) {
        const open = onOpenFileLink === undefined ? undefined : () => onOpenFileLink({
          path,
          ...(ref.line !== undefined ? { line: ref.line } : {}),
          ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {}),
        });
        return wrap({ kind: 'file', path },
          (activate, dismiss) => <button type="button" className={styles.link} data-nc-ref-kind={image ? undefined : 'file'} title={path} onClick={open === undefined ? activate : () => { dismiss(); open(); }}>{body}</button>, open);
      }
    }
  }
  const url = externalPreviewUrl(destination);
  if (url !== null) {
    return wrap({ kind: 'web', url, image: image || /\.(png|jpe?g|gif|webp|avif|svg)(?:[?#]|$)/i.test(url) },
      (activate) => <button type="button" className={styles.link} data-nc-ref-kind="web" onClick={activate}>{body}</button>);
  }
  return body;
}
