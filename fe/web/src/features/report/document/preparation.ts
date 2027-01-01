import type { ReportDocumentDto } from "../../../../../core/api/perga-v1.ts";
import { reportDocumentReferenceRepository,reportReferenceRepository,type ReferenceRepository } from '../../../../../core/domain/report-references.ts';
import {
  deriveMarkdownOutline, deriveReportOutline, readReportDocument, resolveReportSectionPlan,
  visibleSectionHeadingLabel,
  type ReportBlock, type ReportBlockSectionPlan, type ReportOutlineItem, type TrackReport,
} from '../../../../../core/domain/report.ts';
import {
  extractOutline, FILE_VIEWER_MAX_DEPTH, fileViewerHeadingIdPolicy, parse, REPORT_MAX_DEPTH,
  reportHeadingIdPolicy, sanitizeAstPolicy, type MarkdownParseResult,
} from '../../../../../core/markdown/public.ts';

export type PreparedProse = Readonly<{
  source: string;
  result: Extract<MarkdownParseResult, { status: 'failed' }> | Readonly<{
    status: 'ready';
    ast: ReturnType<typeof sanitizeAstPolicy>;
    headingIds: ReadonlyMap<number, string>;
  }>;
}>;

export type PreparedSectionHeading = Readonly<{
  id: string;
  title: string;
  prose: PreparedProse;
}>;

export type PreparedReportBlock =
  | Readonly<{ block: Extract<ReportBlock, { kind: 'prose' }>; sectionHeading: PreparedSectionHeading | null; prose: PreparedProse }>
  | Readonly<{ block: Exclude<ReportBlock, { kind: 'prose' }>; sectionHeading: PreparedSectionHeading | null; prose: null }>;

type PreparedMetadata = Readonly<{
  outline: readonly ReportOutlineItem[];
  referenceRepository: ReferenceRepository | null;
}>;

export type PreparedReport = PreparedMetadata & (
  | Readonly<{ kind: 'empty'; report: null }>
  | Readonly<{ kind: 'legacy'; report: TrackReport; prose: PreparedProse; outlineOnly: boolean }>
  | Readonly<{ kind: 'blocks'; report: TrackReport; blocks: readonly PreparedReportBlock[]; previewFallback: PreparedProse | null; outlineOnly: boolean }>
);

/** One syntax preparation; admission and navigation remain in the current renderer context. */
export function prepareProse(
  source: string,
  blockId: string | null,
  readMarkdown: typeof parse = parse,
): PreparedProse {
  const parsed = readMarkdown(source);
  if (parsed.status === 'failed') return { source, result: parsed };
  const headingIds = blockId === null ? new Map<number, string>()
    : new Map(extractOutline([{ context: { blockId }, ast: parsed.value }], {
      maxDepth: REPORT_MAX_DEPTH, headingId: reportHeadingIdPolicy,
      textPolicy: 'non-empty-heading-label', referenceText: 'visible', traversal: 'recursive',
    }).map(heading => [heading.position.start.offset ?? -1, heading.id]));
  return { source, result: { status: 'ready', ast: sanitizeAstPolicy(parsed.value, { rawHtml: 'drop' }), headingIds } };
}

export function hasVisibleProse(prose: PreparedProse | null): prose is PreparedProse {
  return prose !== null && (prose.result.status === 'failed' || prose.result.ast.children.length > 0);
}

function headingsOnly(prose: PreparedProse): boolean {
  return prose.result.status === 'ready' && prose.result.ast.children.every(block => block.type === 'heading');
}

/** Local to one preparation, including failed parses; the returned model never retains this reader. */
function sharedMarkdownReader(): typeof parse {
  const parsed = new Map<string, MarkdownParseResult>();
  return source => {
    let result = parsed.get(source);
    if (result === undefined) { result = parse(source); parsed.set(source, result); }
    return result;
  };
}

/** A file uses `self`; a referenced block uses its whole report (`null` when that context is absent). */
export type PreviewReferenceContext = 'self' | TrackReport | null;
export function preparePreviewProse(source: string, context: PreviewReferenceContext) {
  const readMarkdown = sharedMarkdownReader();
  const referenceRepository = context === 'self'
    ? reportReferenceRepository([source], readMarkdown)
    : reportDocumentReferenceRepository(context, readMarkdown);
  return { prose: prepareProse(source, null, readMarkdown), referenceRepository };
}

function prepareSectionHeading(
  plan: ReportBlockSectionPlan | undefined,
  readMarkdown: typeof parse,
): PreparedSectionHeading | null {
  if (plan === undefined || plan.sectionHeadingId === null || plan.sectionHeadingMarkdown === null) {
    return null;
  }
  const title = plan.sectionHeadingMarkdown.slice(2);
  const parsed = readMarkdown(plan.sectionHeadingMarkdown);
  if (parsed.status === 'failed') {
    return { id: plan.sectionHeadingId, title, prose: { source: plan.sectionHeadingMarkdown, result: parsed } };
  }
  const headingOffset = parsed.value.children[0]?.position.start.offset ?? 0;
  const hasVisibleLabel = visibleSectionHeadingLabel(plan.sectionHeadingMarkdown, readMarkdown) !== null;
  return {
    id: plan.sectionHeadingId,
    title,
    prose: {
      source: plan.sectionHeadingMarkdown,
      result: {
        status: 'ready',
        ast: sanitizeAstPolicy(parsed.value, { rawHtml: 'drop' }),
        headingIds: hasVisibleLabel ? new Map([[headingOffset, plan.sectionHeadingId]]) : new Map(),
      },
    },
  };
}

function prepareMarkdownProse(source: string, readMarkdown: typeof parse): PreparedProse {
  const parsed = readMarkdown(source);
  if (parsed.status === 'failed') return { source, result: parsed };
  const headingIds = new Map(extractOutline([{ context: undefined, ast: parsed.value }], {
    maxDepth: FILE_VIEWER_MAX_DEPTH,
    headingId: fileViewerHeadingIdPolicy,
    textPolicy: 'non-empty-heading-label',
    referenceText: 'visible',
    traversal: 'recursive',
  }).map(heading => [heading.position.start.offset ?? -1, heading.id]));
  return { source, result: { status: 'ready', ast: sanitizeAstPolicy(parsed.value, { rawHtml: 'drop' }), headingIds } };
}

/** Report-local work sharing. Core continues to own parsing, excerpts, references and heading policy. */
export function prepareReportDocument(report: TrackReport | null): PreparedReport {
  if (report === null) return { kind: 'empty', report, outline: [], referenceRepository: null };
  const readMarkdown = sharedMarkdownReader();
  const referenceRepository = reportDocumentReferenceRepository(report, readMarkdown);
  const outline = deriveReportOutline(report.blocks, readMarkdown);
  if (report.blocks === null) {
    const prose = prepareProse(report.body || report.summary, null, readMarkdown);
    return { kind: 'legacy', report, outline, referenceRepository, prose, outlineOnly: headingsOnly(prose) };
  }
  const sectionPlan = resolveReportSectionPlan(report.blocks);
  const blocks: PreparedReportBlock[] = report.blocks.map((block, index) => {
    const sectionHeading = prepareSectionHeading(sectionPlan[index], readMarkdown);
    return block.kind === 'prose'
      ? { block, sectionHeading, prose: prepareProse(block.payload.markdown, block.id, readMarkdown) }
      : { block, sectionHeading, prose: null };
  });
  const fallback = report.body || report.summary;
  const previewFallback = fallback && !blocks.some(slot => hasVisibleProse(slot.prose) || hasVisibleProse(slot.sectionHeading?.prose ?? null))
    ? prepareProse(fallback, null, readMarkdown) : null;
  return { kind: 'blocks', report, outline, referenceRepository, blocks, previewFallback,
    outlineOnly: blocks.every((slot) => slot.block.sectionH1 === undefined && slot.prose !== null && headingsOnly(slot.prose)) };
}

/** Standalone workspace Markdown preview: shares parsing across references, outline, and heading anchors. */
export function prepareMarkdownDocument(report: TrackReport): PreparedReport {
  const readMarkdown = sharedMarkdownReader();
  const source = report.body || report.summary;
  const referenceRepository = reportDocumentReferenceRepository(report, readMarkdown);
  const outline = deriveMarkdownOutline(source, readMarkdown);
  const prose = prepareMarkdownProse(source, readMarkdown);
  return { kind: 'legacy', report, outline, referenceRepository, prose, outlineOnly: false };
}

export type ReportPreparationPort = (report: TrackReport | null, signal: AbortSignal) => PreparedReport | Promise<PreparedReport>;

/** Cheap canonical input identity. It contains no prepared syntax or live capabilities. */
export type ReportSource = Readonly<{ report: TrackReport | null }>;

/** Per-router derived data only. Weak keys do not extend document reachability. */
export function createReportPreparationCache() {
  const documents = new WeakMap<ReportDocumentDto, ReportSource>();
  const prepared = new WeakMap<ReportSource, PreparedReport>();
  const empty = prepareReportDocument(null);
  return {
    documentSource(document: ReportDocumentDto): ReportSource {
      let source = documents.get(document);
      if (source === undefined) {
        source = { report: readReportDocument(document) };
        documents.set(document, source);
        if (source.report === null) prepared.set(source, empty);
      }
      return source;
    },
    peek: (source: ReportSource): PreparedReport | undefined => prepared.get(source),
    async prepare(source: ReportSource, execute: ReportPreparationPort, signal: AbortSignal): Promise<PreparedReport> {
      signal.throwIfAborted();
      const cached = prepared.get(source);
      if (cached !== undefined) return cached;
      const result = await execute(source.report, signal);
      signal.throwIfAborted();
      prepared.set(source, result);
      return result;
    },
  };
}

export type ReportPreparationCache = ReturnType<typeof createReportPreparationCache>;
