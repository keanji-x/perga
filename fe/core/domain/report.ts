import { z } from 'zod';
import type { ReportDocumentDto } from '../api/perga-v1.js';
import {
  extractOutline,
  FILE_VIEWER_MAX_DEPTH,
  fileViewerHeadingIdPolicy,
  markdownBlocksExcerpt,
  parse,
  REPORT_MAX_DEPTH,
  reportHeadingIdPolicy,
  type MarkdownParseResult,
  type NormalizedBlock,
} from '../markdown/public.js';
import { widgetBlockPayloadSchema, type WidgetBlockPayload } from './report-widget.js';

/** Client registry kind for the headless report presentation. */
export const TRACK_REPORT_CARD_KIND = 'track-report';

export type ReportBlock =
  | Readonly<{ id: string; kind: 'prose'; sectionH1?: string; payload: { markdown: string } }>
  | Readonly<{ id: string; kind: 'widget'; sectionH1?: string; payload: WidgetBlockPayload }>
  | Readonly<{ id: string; kind: 'unsupported'; sectionH1?: string; declaredKind: string }>;

const blockWireSchema = z.object({
  id: z.string().min(1),
  kind: z.string(),
  rev: z.number().int().nonnegative().optional(),
  sectionH1: z.string().nullish(),
  markdown: z.string().nullish(),
  payload: z.unknown().optional(),
});

const proseBlockPayloadSchema = z.object({ markdown: z.string() });

function toReportBlock(wire: z.infer<typeof blockWireSchema>): ReportBlock {
  const { id, kind, markdown } = wire;
  // Preserve the exact wire string (including U+FEFF) for ordinal parity with ReportDocEngine.RenderMarkdown.
  const sectionH1 = wire.sectionH1 != null && /[^\s]|\uFEFF/.test(wire.sectionH1) ? wire.sectionH1 : undefined;
  const section = sectionH1 === undefined ? {} : { sectionH1 };
  if (kind === 'prose') {
    const parsed = proseBlockPayloadSchema.safeParse(wire.payload ?? { markdown });
    if (parsed.success) return { id, kind, ...section, payload: parsed.data };
  }
  if (kind === 'widget') {
    let payload = wire.payload;
    if (payload == null && markdown != null) {
      try { payload = JSON.parse(markdown); } catch { /* unreadable payload */ }
    }
    const parsed = widgetBlockPayloadSchema.safeParse(payload);
    if (parsed.success) return { id, kind, ...section, payload: parsed.data };
  }
  return { id, kind: 'unsupported', ...section, declaredKind: kind };
}

/** A deliberately narrow read: `schemaVersion` stays unparsed so a newer payload stays readable. */
export const trackReportPayloadSchema = z.object({
  pergaSnapshot: z.boolean().optional(),
  docRev: z.number().int().nonnegative().optional(),
  pinnedMarkdown: z.string().default(''),
  pinnedRev: z.number().int().nonnegative().default(0),
  summary: z.string().default(''),
  body: z.string().default(''),
  blocks: z.unknown().nullish(),
});

export type TrackReport = Readonly<{
  pinnedMarkdown: string;
  pinnedRev: number;
  docRev?: number;
  blockRevs?: Readonly<Record<string, number>>;
  summary: string;
  /** Markdown source — the flat projection, and the only content a v1 row has. */
  body: string;
  /** `null` on a v1 row: blocks were not persisted, so `body` is all there is. */
  blocks: readonly ReportBlock[] | null;
}>;

/** The aggregate report is a document, independent of Workbench cards. */
export function readReportDocument(document: ReportDocumentDto): TrackReport | null {
  return readTrackReportPayload({ ...document, pergaSnapshot: true });
}

/** Shared resource and owner cards consume the same block parser. */
export function readTrackReportPayload(payload: unknown): TrackReport | null {
  const parsed = trackReportPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { pinnedMarkdown, pinnedRev } = parsed.data;
  const summary = parsed.data.summary.trim();
  const body = parsed.data.body.trim();
  const blockRevs: Record<string, number> = {};
  // One malformed block must cost only that block.
  const blocks = Array.isArray(parsed.data.blocks)
    ? parsed.data.blocks.flatMap((candidate) => {
      const wire = blockWireSchema.safeParse(candidate);
      if (!wire.success) return [];
      if (wire.data.rev !== undefined) blockRevs[wire.data.id] = wire.data.rev;
      return [toReportBlock(wire.data)];
    })
    : null;
  const isPerga = parsed.data.pergaSnapshot === true;
  const allBlankProse = blocks !== null
    && blocks.length > 0
    && blocks.every((block) => block.kind === 'prose' && block.payload.markdown.trim() === '' && block.sectionH1 === undefined);
  // An empty blocks array (or untouched blank Perga seed prose) is the same emptiness as a blank body.
  if (pinnedMarkdown === '' && summary === '' && body === '' && (blocks === null || blocks.length === 0 || (isPerga && allBlankProse))) {
    return null;
  }
  return {
    ...(isPerga && parsed.data.docRev !== undefined ? { docRev: parsed.data.docRev, blockRevs } : {}),
    pinnedMarkdown,
    pinnedRev,
    summary,
    body,
    blocks,
  };
}

/* Outline: the shape is decided by the blocks, not by the headings. */

export type ReportOutlineChild = Readonly<{ blockId: string; label: string }>;
export type ReportOutlineItem = Readonly<{
  /** The anchor to scroll to: a heading id inside a prose block, or a block id. */
  blockId: string;
  label: string;
  /** Visible prose owned by this section; empty when it has no body text. */
  excerpt: string;
  /** Continuous across blocks; `null` for a non-prose block with no section above it. */
  number: number | null;
  children: readonly ReportOutlineChild[];
}>;

export function reportSectionHeadingId(blockId: string, reservedIds?: ReadonlySet<string>): string {
  const base = blockId.slice(0, 61);
  let candidate = `${base}-h0`;
  if (reservedIds === undefined || !reservedIds.has(candidate)) return candidate;
  for (let suffix = 1; ; suffix += 1) {
    const tag = `-s${suffix}`;
    candidate = `${blockId.slice(0, 64 - tag.length)}${tag}`;
    if (!reservedIds.has(candidate)) return candidate;
  }
}

export type ReportBlockSectionPlan = Readonly<{
  sectionHeadingId: string | null;
  sectionHeadingMarkdown: string | null;
}>;

/**
 * Mirrors `ReportDocEngine.RenderMarkdown`: emits `# <sectionH1>` whenever `block.sectionH1`
 * changes ordinally to a new non-empty value, leaving every block's own markdown verbatim.
 */
export function resolveReportSectionPlan(
  blocks: readonly ReportBlock[],
): readonly ReportBlockSectionPlan[] {
  const reservedIds = new Set(blocks.map(block => block.id));
  let emittedSection: string | null = null;

  return blocks.map((block) => {
    const nextSection = block.sectionH1 ?? null;
    const isNewSection = nextSection !== null && nextSection !== emittedSection;
    emittedSection = nextSection;
    if (!isNewSection) {
      return { sectionHeadingId: null, sectionHeadingMarkdown: null };
    }
    const id = reportSectionHeadingId(block.id, reservedIds);
    reservedIds.add(id);
    return {
      sectionHeadingId: id,
      sectionHeadingMarkdown: `# ${nextSection.replace(/[\r\n]+/g, ' ')}`,
    };
  });
}

export function visibleSectionHeadingLabel(headingMarkdown: string, readMarkdown: typeof parse = parse): string | null {
  const parsed = readMarkdown(headingMarkdown);
  if (parsed.status !== 'ready') return null;
  const [heading] = extractOutline([{ context: undefined, ast: parsed.value }], {
    maxDepth: 1,
    headingId: fileViewerHeadingIdPolicy,
    textPolicy: 'non-empty-heading-label',
    referenceText: 'visible',
    traversal: 'recursive',
  });
  return heading?.text ?? null;
}

function collectSectionExcerpts(
  nodes: readonly NormalizedBlock[],
  sectionOffsets: ReadonlyMap<number, number>,
  sectionCount: number,
): Readonly<{ leading: string; sections: readonly string[] }> {
  const leading: string[] = [];
  const buckets = Array.from({ length: sectionCount }, () => [] as string[]);
  let active = -1;
  const visit = (children: readonly NormalizedBlock[]): void => {
    for (const node of children) {
      if (node.type === 'heading') {
        const next = sectionOffsets.get(node.position.start.offset);
        if (next !== undefined) active = next;
        continue;
      }
      if (node.type === 'blockquote') { visit(node.children); continue; }
      if (node.type === 'list') { for (const item of node.children) visit(item.children); continue; }
      const snippet = markdownBlocksExcerpt([node]);
      if (snippet !== '') (active === -1 ? leading : buckets[active]).push(snippet);
    }
  };
  visit(nodes);
  return {
    leading: leading.join(' '),
    sections: buckets.map(parts => parts.join(' ')),
  };
}

/**
 * Derive the outline: every H1 (including `sectionH1` transitions) is a numbered top-level item,
 * an H2 hangs beneath the H1 above it (or stays top-level with no preceding H1), and a non-prose
 * block hangs under the numbered section above it or becomes an unnumbered top-level item.
 */
export function deriveReportOutline(blocks: readonly ReportBlock[] | null, readMarkdown: typeof parse = parse): ReportOutlineItem[] {
  if (blocks === null) return [];
  const sectionPlan = resolveReportSectionPlan(blocks);
  const outline: ReportOutlineItem[] = [];
  let sectionNumber = 0;
  let lastNumbered: { children: ReportOutlineChild[] } | null = null;
  let lastH1: { children: ReportOutlineChild[] } | null = null;

  const pushProseHeadings = (blockId: string, parsed: MarkdownParseResult): void => {
    if (parsed.status === 'failed') return;
    const headings = extractOutline([{ context: { blockId }, ast: parsed.value }], {
      maxDepth: REPORT_MAX_DEPTH,
      headingId: reportHeadingIdPolicy,
      textPolicy: 'non-empty-heading-label',
      referenceText: 'visible',
      traversal: 'recursive',
    });
    const sectionOffsets = new Map<number, number>();
    const addedOutlineIndices: number[] = [];
    for (const heading of headings) {
      if (heading.depth === 2 && lastH1 !== null) {
        lastH1.children.push({ blockId: heading.id, label: heading.text });
        continue;
      }
      sectionOffsets.set(heading.position.start.offset, addedOutlineIndices.length);
      sectionNumber += 1;
      const children: ReportOutlineChild[] = [];
      addedOutlineIndices.push(outline.length);
      outline.push({ blockId: heading.id, label: heading.text, excerpt: '', number: sectionNumber, children });
      lastNumbered = { children };
      if (heading.depth === 1) lastH1 = { children };
    }
    const excerpts = collectSectionExcerpts(parsed.value.children, sectionOffsets, addedOutlineIndices.length);
    const firstAdded = addedOutlineIndices[0] ?? outline.length;
    const previous = firstAdded > 0 ? outline[firstAdded - 1] : undefined;
    if (previous !== undefined && previous.number !== null && excerpts.leading !== '') {
      outline[firstAdded - 1] = { ...previous, excerpt: `${previous.excerpt} ${excerpts.leading}`.trim() };
    }
    for (const [slot, outlineIndex] of addedOutlineIndices.entries()) {
      const item = outline[outlineIndex];
      const excerpt = excerpts.sections[slot] ?? '';
      if (item !== undefined && excerpt !== '') outline[outlineIndex] = { ...item, excerpt };
    }
  };

  for (const [blockIndex, block] of blocks.entries()) {
    const plan = sectionPlan[blockIndex];
    if (plan?.sectionHeadingId != null && plan.sectionHeadingMarkdown !== null) {
      const sectionLabel = visibleSectionHeadingLabel(plan.sectionHeadingMarkdown, readMarkdown);
      if (sectionLabel !== null) {
        sectionNumber += 1;
        const children: ReportOutlineChild[] = [];
        outline.push({ blockId: plan.sectionHeadingId, label: sectionLabel, excerpt: '', number: sectionNumber, children });
        lastNumbered = { children };
        lastH1 = { children };
      }
    }
    if (block.kind === 'prose') {
      pushProseHeadings(block.id, readMarkdown(block.payload.markdown));
      continue;
    }
    const label = block.kind === 'widget' ? block.payload.title || block.payload.use : block.declaredKind;
    const child: ReportOutlineChild = { blockId: block.id, label };
    if (lastNumbered === null) {
      outline.push({ blockId: block.id, label: child.label, excerpt: '', number: null, children: [] });
      continue;
    }
    lastNumbered.children.push(child);
  }
  return outline;
}

/**
 * Derive an outline for a standalone Markdown workspace file using the file-viewer heading ID policy.
 * Documents with a single H1 title promote H2 headings to top-level rail items so chapters stay navigable.
 */
export function deriveMarkdownOutline(markdown: string, readMarkdown: typeof parse = parse): ReportOutlineItem[] {
  const parsed = readMarkdown(markdown);
  if (parsed.status === 'failed') return [];
  const headings = extractOutline([{ context: undefined, ast: parsed.value }], {
    maxDepth: FILE_VIEWER_MAX_DEPTH,
    headingId: fileViewerHeadingIdPolicy,
    textPolicy: 'non-empty-heading-label',
    referenceText: 'visible',
    traversal: 'recursive',
  });
  if (headings.length === 0) return [];

  let topLevelMaxDepth: number = FILE_VIEWER_MAX_DEPTH;
  for (let depth = 1; depth <= FILE_VIEWER_MAX_DEPTH; depth += 1) {
    if (headings.filter(heading => heading.depth <= depth).length >= 2) {
      topLevelMaxDepth = depth;
      break;
    }
  }

  const sectionOffsets = new Map<number, number>();
  const outline: ReportOutlineItem[] = [];
  let sectionNumber = 0;
  let currentTop: { children: ReportOutlineChild[] } | null = null;
  for (const heading of headings) {
    if (heading.depth > topLevelMaxDepth) {
      if (heading.depth === topLevelMaxDepth + 1 && currentTop !== null) {
        currentTop.children.push({ blockId: heading.id, label: heading.text });
      }
      continue;
    }
    sectionOffsets.set(heading.position.start.offset, outline.length);
    sectionNumber += 1;
    const children: ReportOutlineChild[] = [];
    outline.push({ blockId: heading.id, label: heading.text, excerpt: '', number: sectionNumber, children });
    currentTop = { children };
  }

  const { sections } = collectSectionExcerpts(parsed.value.children, sectionOffsets, outline.length);
  return outline.map((item, index) => ({ ...item, excerpt: sections[index] ?? '' }));
}

const TRACK_REPORT_LINK_PREFIX = 'perga://track/';
const TRACK_REPORT_LINK_TARGET = /^([^/?#]+)(?:#([^#]+))?$/;
const SESSION_LINK_PREFIX = 'perga://session/';
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function trackReportLinkUrl(trackId: string): string {
  return `${TRACK_REPORT_LINK_PREFIX}${encodeURIComponent(trackId)}`;
}

/** Report block and Flow node anchors. Invalid fragments are dropped from Track links. */
export const REPORT_ANCHOR_PATTERN = /^(?:flow:[a-z0-9][a-z0-9._:-]{0,63}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

export type ReportLinkTarget = Readonly<{ trackId: string; blockId: string | null }>;

export function parseReportLink(destination: string): ReportLinkTarget | null {
  if (!destination.startsWith(TRACK_REPORT_LINK_PREFIX)) return null;
  const match = TRACK_REPORT_LINK_TARGET.exec(destination.slice(TRACK_REPORT_LINK_PREFIX.length));
  if (match === null) return null;
  const trackId = match[1] ?? '';
  const blockId = match[2];
  if (trackId === '') return null;
  let decodedTrackId = trackId;
  try {
    decodedTrackId = decodeURIComponent(trackId);
  } catch {
    // Agent-written links must remain navigable even when an escape is malformed.
  }
  return {
    trackId: decodedTrackId,
    blockId: blockId !== undefined && REPORT_ANCHOR_PATTERN.test(blockId) ? blockId : null,
  };
}

export type SessionLinkTarget = Readonly<{ sessionId: string }>;

export function sessionLinkUrl(sessionId: string): string {
  return `${SESSION_LINK_PREFIX}${encodeURIComponent(sessionId)}`;
}

export function parseSessionLink(destination: string): SessionLinkTarget | null {
  if (!destination.startsWith(SESSION_LINK_PREFIX)) return null;
  try {
    const sessionId = decodeURIComponent(destination.slice(SESSION_LINK_PREFIX.length));
    return SESSION_ID_PATTERN.test(sessionId) ? { sessionId } : null;
  } catch {
    return null;
  }
}
