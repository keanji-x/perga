import { Prose, proseClasses } from '../../../ui/prose/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { EmptyState } from '../../../ui/empty-state/public.tsx';
import { useCompactViewport } from '../../../ui/viewport/public.ts';
// The report document — the main column on a track and an area: a sequence of typed blocks.

import { useEffect, useMemo, useRef, type ReactNode } from 'react';

import { PreparedProseBlock, PlainReportText, ProseBlock } from './content.tsx';
export { PreparedProseBlock, ProseBlock, ReportTextLink } from './content.tsx';
import type { LineRange } from '../../../../../core/domain/markdown-line-target.ts';
import type { ReportPergaRef } from '../../../../../core/domain/perga-ref.ts';
import type { ReferenceRepository } from '../../../../../core/domain/report-references.ts';
import type { ReportBlock, ReportLinkTarget, SessionLinkTarget, TrackReport } from '../../../../../core/domain/report.ts';
import { type ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import { isTemplateViewsState, type TemplateViewsProjection, type TemplateViewsState } from '../../../../../core/domain/report-widget.ts';
import type { FlowProjection } from '../../../../../core/domain/report-flow.ts';
import {
  type ReportFileLinkTarget,
} from '../../../../../core/domain/report-file.ts';
import { type ReportSourceLinkTarget } from '../../../../../core/domain/report-source.ts';
import { type ReportLinkPreviewResources } from '../link-preview/public.tsx';
import type { ReportSourceInsertion } from '../source/placement.ts';
import { prepareReportDocument, type PreparedReport, type PreparedReportBlock } from './preparation.ts';
import { revealReportAnchor } from '../anchor/public.ts';
import { ReportFlowBlock, type FlowArrival, type ReportFlowBlockProps } from '../flow/public.tsx';
import { PinnedContext } from '../pinned/public.tsx';
import { ReportWidgetBlock } from '../widget/public.tsx';
import { SelectionActionPopover } from '../../../ui/selection-action/public.tsx';
import { useReportSelectionQuote } from './selection-quote.ts';
import styles from './document.module.css';

export type ReportDocumentProps = Readonly<{
  /** The track's report. `null` when it has none. */
  report: TrackReport | null;
  /** Owning track ID used to resolve `perga://report/<blockId>` shorthands even without `linkPreview`. */
  trackId?: string;
  /** Prepared by the report owner; when supplied, it must describe this exact immutable report. */
  preparation?: PreparedReport;
  /** What the empty state should offer, which differs per route. */
  empty: ReactNode;
  /** Owning page presentation for a heading-only report. */
  outlineEmpty?: ReactNode;
  /** The outline rail, which hangs in the document's leading gutter. */
  rail?: ReactNode;
  /** The byline row (`Planner Agent · 2h`), composed by `app/router`. */
  byline?: ReactNode;
  /** The open citation and its position in this document. */
  sourceInsertion?: ReportSourceInsertion;
  /** How many backlinks land on each block, for the sidenote markers. */
  backlinkCounts?: ReadonlyMap<string, number>;
  /** Opens the Track or report anchor targeted by a report link. */
  onOpenLink?: (target: ReportLinkTarget) => void;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
  /** A file link admitted beneath `fileRoot` was activated. */
  onOpenFileLink?: (target: ReportFileLinkTarget) => void;
  /** Opens a Worker conversation linked from a Report widget. */
  onOpenWorker?: (sessionId: string) => void;
  /** Opens a Track linked from a Report widget or Flow node. */
  onOpenTrack?: (trackId: string) => void;
  /** A `perga://source/…` citation was activated. Absent ⇒ citations render as an inline badge plus their label. */
  onOpenSourceLink?: (target: ReportSourceLinkTarget) => void;
  /** Absolute root used to admit relative or already-absolute workspace links. */
  fileRoot?: string;
  /** Workspace-relative directory containing the Markdown currently rendered. */
  fileBasePath?: string;
  linkPreview?: ReportLinkPreviewResources;
  /** The anchor the reader arrived at, from a deep link or a backlink. */
  arrivalAnchorId?: string | null;
  /** App-composed rows shared with the task inventory when execution evidence is loaded. */
  taskRows?: readonly ReportTaskRow[];
  /** Live facts, computed values, Flow, and bundled widgets. */
  templateViews?: TemplateViewsProjection | TemplateViewsState;
  /** Whether to auto-inject `builtin:flow` when the Track has flow nodes but no explicit flow widget. Defaults to true. */
  allowAutoFlow?: boolean;
  flowArrival?: FlowArrival;
  onControlFlowNode?: ReportFlowBlockProps['onControlFlowNode'];
  /** Whether this document represents a committed Track report (`data-nc-report`). Defaults to true. */
  authored?: boolean;
  /** Optional 1-based source line range to highlight in standalone Markdown documents. */
  highlightLines?: LineRange;
  /** Desktop-only callback when the reader quotes selected Report text into the Composer. */
  onQuoteSelection?: (ref: ReportPergaRef) => void;
}>;

function resolveAutoFlow(
  templateViews: TemplateViewsProjection | TemplateViewsState | undefined,
  blocks: readonly ReportBlock[] | null,
): FlowProjection | null {
  const projection = isTemplateViewsState(templateViews)
    ? (templateViews.status === 'ready' ? templateViews.projection : undefined)
    : templateViews;
  const flow = projection?.flow;
  if (flow == null || (flow.nodes.length === 0 && flow.archived.length === 0)) return null;
  const hasExplicitFlowWidget = (blocks ?? []).some(
    (block) => block.kind === 'widget' && block.payload.use === 'builtin:flow',
  );
  return hasExplicitFlowWidget ? null : flow;
}

/** Agent-authored destinations become admitted preview controls. Navigation stays behind typed callbacks or explicit external activation. */
export function ReportDocument({
  report, trackId, preparation, empty, outlineEmpty, rail, byline, sourceInsertion, backlinkCounts, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenWorker, onOpenTrack, onOpenSourceLink, fileRoot, fileBasePath, linkPreview,
  templateViews, flowArrival, onControlFlowNode, allowAutoFlow = true, authored = true, arrivalAnchorId, taskRows, highlightLines, onQuoteSelection,
}: ReportDocumentProps) {
  const compactViewport = useCompactViewport();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const selectionQuote = useReportSelectionQuote(stageRef, !compactViewport && onQuoteSelection !== undefined);
  const prepared = useMemo(() => preparation ?? prepareReportDocument(report), [preparation, report]);
  if (prepared.report !== report) throw new Error('Report preparation does not match the displayed report');
  const { referenceRepository } = prepared;
  useEffect(() => {
    if (arrivalAnchorId === null || arrivalAnchorId === undefined) return;
    revealReportAnchor(arrivalAnchorId);
  }, [arrivalAnchorId]);

  const textContext = { trackId, referenceRepository, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenSourceLink, fileRoot, fileBasePath, linkPreview, templateViews };
  const autoFlow = allowAutoFlow ? resolveAutoFlow(templateViews, report?.blocks ?? null) : null;
  const autoFlowNode = autoFlow === null ? null : (() => {
    return (
      <div className={styles.row} data-nc-auto-flow="">
        <div className={styles.block} data-nc-report-reading="" data-nc-link-reading="">
          <ReportFlowBlock
            flow={autoFlow}
            arrival={flowArrival}
            renderText={(text) => <PlainReportText text={text} context={textContext} />}
            renderMarkdown={(markdown, key) => (
              <ProseBlock markdown={markdown} blockId={key} density="compact" {...textContext} />
            )}
            onOpenWorker={onOpenWorker}
            onOpenTrack={onOpenTrack}
            onControlFlowNode={onControlFlowNode}
          />
        </div>
      </div>
    );
  })();

  const pinnedMarkdown = report?.pinnedMarkdown ?? '';
  const showPin = pinnedMarkdown !== '';
  if (!showPin && prepared.kind === 'empty' && autoFlowNode === null) return <>{empty}</>;
  const hasOnlyOutline = !showPin && prepared.kind !== 'empty' && prepared.outlineOnly && autoFlowNode === null;
  if (hasOnlyOutline && outlineEmpty !== undefined) return <>{outlineEmpty}</>;
  const outlineOnly = compactViewport && hasOnlyOutline;

  const article = (
    <Prose as="article" density="document" className={`${styles.doc} ${outlineOnly ? styles.outlineOnly : ''}`} data-nc-report={authored ? '' : undefined} tabIndex={-1}>
      {outlineOnly && <div className={styles.mobileEmpty}><EmptyState icon={<Icon name="file" />} title="Progress will be compiled here" description="Describe what you want to accomplish; the plan and findings will take shape as you converse." /></div>}
      {rail}
      {byline !== undefined && <div className={styles.byline}>{byline}</div>}
      {showPin && <div className={styles.block} data-nc-report-reading="" data-nc-link-reading="">
        <PinnedContext markdown={pinnedMarkdown} context={textContext} />
      </div>}
      {autoFlowNode}
      {prepared.kind === 'legacy'
        ? (
          <div className={styles.row}>
            <div className={styles.block} data-nc-report-reading="" data-nc-link-reading="" data-nc-report-source-block="">
              <PreparedProseBlock
                prepared={prepared.prose}
                trackId={trackId}
                sourceInsertion={sourceInsertion}
                highlightLines={highlightLines}
                referenceRepository={referenceRepository} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink}
                onOpenFileLink={onOpenFileLink}
                onOpenSourceLink={onOpenSourceLink}
                fileRoot={fileRoot}
                fileBasePath={fileBasePath}
                linkPreview={linkPreview}
                templateViews={templateViews}
              />
            </div>
          </div>
        )
        : prepared.kind === 'blocks' && (() => {
          const renderSlot = (slot: PreparedReportBlock) => (
            <BlockSlot
              key={slot.block.id}
              trackId={trackId}
              slot={slot}
              sourceInsertion={sourceInsertion?.position?.blockId === slot.block.id ? sourceInsertion : undefined}
              backlinks={backlinkCounts?.get(slot.block.id) ?? 0}
              referenceRepository={referenceRepository} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink}
              onOpenFileLink={onOpenFileLink}
              onOpenWorker={onOpenWorker}
              onOpenTrack={onOpenTrack}
              taskRows={taskRows}
              onOpenSourceLink={onOpenSourceLink}
              fileRoot={fileRoot}
              fileBasePath={fileBasePath}
              linkPreview={linkPreview}
              templateViews={templateViews}
              flowArrival={flowArrival}
              onControlFlowNode={onControlFlowNode}
            />
          );
          return (
            <>
              {prepared.blocks.map(renderSlot)}
              {sourceInsertion !== undefined && !prepared.blocks.some(({ block }) => block.id === sourceInsertion.position?.blockId)
                && <div className={styles.block}>{sourceInsertion.content}</div>}
            </>
          );
        })()}
    </Prose>
  );
  return (
    <div ref={stageRef} className={styles.stage}>
      {article}
      {selectionQuote.pending !== null && onQuoteSelection !== undefined && (
        <SelectionActionPopover
          rect={selectionQuote.pending.rect}
          label="Comment"
          onDismiss={selectionQuote.dismiss}
          onAction={() => {
            const quoted = selectionQuote.pending?.ref;
            selectionQuote.dismiss();
            if (quoted !== undefined) onQuoteSelection(quoted);
          }}
        />
      )}
    </div>
  );
}

/** One block, plus the sidenote that belongs to it. Reports are read-only publications. */
function BlockSlot({
  trackId, slot, backlinks, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenWorker, onOpenTrack, taskRows, onOpenSourceLink, fileRoot, fileBasePath, linkPreview, referenceRepository, templateViews, flowArrival, onControlFlowNode, sourceInsertion,
}: {
  trackId?: string;
  referenceRepository: ReferenceRepository | null;
  slot: PreparedReportBlock;
  backlinks: number;
  onOpenLink?: (target: ReportLinkTarget) => void;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
  onOpenFileLink?: (target: ReportFileLinkTarget) => void;
  onOpenWorker?: (sessionId: string) => void;
  onOpenTrack?: (trackId: string) => void;
  taskRows?: readonly ReportTaskRow[];
  onOpenSourceLink?: (target: ReportSourceLinkTarget) => void;
  fileRoot?: string;
  fileBasePath?: string;
  linkPreview?: ReportLinkPreviewResources;
  templateViews?: ReportDocumentProps['templateViews'];
  flowArrival?: FlowArrival;
  onControlFlowNode?: ReportFlowBlockProps['onControlFlowNode'];
  sourceInsertion?: ReportSourceInsertion;
}) {
  const { block, sectionHeading, prose } = slot;
  const headingSourceInsertion = sectionHeading !== null && sourceInsertion?.position?.sectionHeading === true
    ? sourceInsertion : undefined;
  const bodySourceInsertion = headingSourceInsertion === undefined ? sourceInsertion : undefined;
  return (
    <div className={styles.row}>
      <div className={styles.block} id={block.id} data-nc-report-reading="" data-nc-link-reading="" data-nc-report-source-block={block.id}>
        {sectionHeading !== null && (
          sectionHeading.prose.result.status === 'ready'
            ? (
              <PreparedProseBlock
                prepared={sectionHeading.prose}
                trackId={trackId}
                sectionHeading
                sourceInsertion={headingSourceInsertion}
                referenceRepository={referenceRepository} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink}
                onOpenFileLink={onOpenFileLink}
                onOpenSourceLink={onOpenSourceLink}
                fileRoot={fileRoot}
                fileBasePath={fileBasePath}
                linkPreview={linkPreview}
                templateViews={templateViews}
              />
            )
            : (
              <>
                <h2 className={`${proseClasses.chapter} ${styles.h1}`} id={sectionHeading.id} data-nc-report-section-heading="">
                  <span className={styles.headingText}>{sectionHeading.title}</span>
                </h2>
                {headingSourceInsertion?.content}
              </>
            )
        )}
        {prose !== null
          ? (
            <PreparedProseBlock
              prepared={prose}
              trackId={trackId}
              sourceInsertion={bodySourceInsertion}
              referenceRepository={referenceRepository} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink}
              onOpenFileLink={onOpenFileLink}
              onOpenSourceLink={onOpenSourceLink}
              fileRoot={fileRoot}
              fileBasePath={fileBasePath}
              linkPreview={linkPreview}
              templateViews={templateViews}
            />
          )
          : <BlockBody trackId={trackId} block={block} taskRows={taskRows} referenceRepository={referenceRepository} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink}
              onOpenFileLink={onOpenFileLink} onOpenWorker={onOpenWorker} onOpenTrack={onOpenTrack} fileRoot={fileRoot} fileBasePath={fileBasePath}
              onOpenSourceLink={onOpenSourceLink} linkPreview={linkPreview} templateViews={templateViews} flowArrival={flowArrival} onControlFlowNode={onControlFlowNode} />}
        {!prose && bodySourceInsertion?.content}
      </div>
      {backlinks > 0 && (
        <span className={styles.sidenote} title={`${backlinks} report${backlinks === 1 ? '' : 's'} cite this block`}>
          ◂ {backlinks}
        </span>
      )}
    </div>
  );
}

/** One bad block may not cost the page: an unknown kind or an unparsable payload degrades to one line. */
function BlockBody({
  trackId, block, taskRows, referenceRepository, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenWorker, onOpenTrack, fileRoot, fileBasePath, onOpenSourceLink, linkPreview, templateViews, flowArrival, onControlFlowNode,
}: {
  trackId?: string;
  referenceRepository: ReferenceRepository | null;
  onOpenLink?: (target: ReportLinkTarget) => void;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
  onOpenFileLink?: (target: ReportFileLinkTarget) => void;
  onOpenWorker?: (sessionId: string) => void;
  onOpenTrack?: (trackId: string) => void;
  fileRoot?: string;
  fileBasePath?: string;
  block: ReportBlock;
  taskRows?: readonly ReportTaskRow[];
  /** A table cell that is one source citation is the same control the prose paints. */
  onOpenSourceLink?: (target: ReportSourceLinkTarget) => void;
  linkPreview?: ReportLinkPreviewResources;
  templateViews?: ReportDocumentProps['templateViews'];
  flowArrival?: FlowArrival;
  onControlFlowNode?: ReportFlowBlockProps['onControlFlowNode'];
}): ReactNode {
  const textContext = { trackId, referenceRepository, onOpenLink, onOpenSessionLink, onOpenFileLink, onOpenSourceLink, fileRoot, fileBasePath, linkPreview, templateViews };
  const renderText = (text: string) => <PlainReportText text={text} context={textContext} />;
  switch (block.kind) {
    case 'widget':
      return (
        <ReportWidgetBlock
          payload={block.payload}
          projection={templateViews}
          flowArrival={flowArrival}
          onControlFlowNode={onControlFlowNode}
          taskRows={taskRows}
          renderText={renderText}
          renderMarkdown={(markdown, key) => (
            <ProseBlock markdown={markdown} blockId={`${block.id}-${key}`} density="compact" {...textContext} />
          )}
          onOpenFile={onOpenFileLink}
          onOpenWorker={onOpenWorker}
          onOpenTrack={onOpenTrack}
        />
      );
    case 'unsupported':
      return (
        <div className={styles.unsupported} role="note">
          unsupported block kind {block.declaredKind}
        </div>
      );
    // `prose` is handled by the slot, which owns the markdown pipeline.
    case 'prose': return null;
  }
}
