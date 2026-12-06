import { formatFileLine, parseReportFileLink } from './report-file.js';
import { parseReportSourceLink } from './report-source.js';
import { parseReportLink, parseSessionLink, REPORT_ANCHOR_PATTERN, sessionLinkUrl, trackReportLinkUrl } from './report.js';

export type ReportPergaRef = Readonly<{
  kind: 'report';
  trackId?: string;
  blockId?: string;
  heading?: string;
  quote?: string;
}>;

export type FilePergaRef = Readonly<{
  kind: 'file';
  path: string;
  line?: number;
  endLine?: number;
  quote?: string;
}>;

export type SourcePergaRef = Readonly<{
  kind: 'source';
  sourceId: string | null;
  quoteId?: string;
  destination: string;
  label?: string;
}>;

export type EntityPergaRef = Readonly<{
  kind: 'entity';
  id: string;
  label?: string;
  quote?: string;
}>;

export type SessionPergaRef = Readonly<{
  kind: 'session';
  sessionId: string;
  label?: string;
  quote?: string;
}>;

/** Universal typed reference shared across Report prose, Composer quotes, and Chat messages. */
export type PergaRef = ReportPergaRef | FilePergaRef | SourcePergaRef | EntityPergaRef | SessionPergaRef;

export type PergaRefSummary = Readonly<{
  id: string;
  tone: PergaRef['kind'];
  label: string;
  meta?: string;
  quote?: string;
}>;

const REPORT_SHORTHAND_PREFIX = 'perga://report/';
const ENTITY_LINK_PREFIX = 'perga://entity/';
const LEADING_REF_LINE = /^> \[([^\]]+)\]\(([^)\s]+)\)(?: ("(?:[^"\\]|\\.)*"))?$/;
const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9]{1,12}$/;
const EMPTY_REFS: readonly PergaRef[] = Object.freeze([]);
const DEFAULT_MAX_QUOTE_LENGTH = 160;

function normalizeRefText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function compactRefQuote(raw: string, maxLength = DEFAULT_MAX_QUOTE_LENGTH): string {
  const normalized = normalizeRefText(raw);
  const chars = Array.from(normalized);
  if (chars.length <= maxLength) return normalized;
  return `${chars.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`;
}

export function parseReportShorthandLink(destination: string): Readonly<{ blockId: string }> | null {
  if (!destination.startsWith(REPORT_SHORTHAND_PREFIX)) return null;
  const raw = destination.slice(REPORT_SHORTHAND_PREFIX.length);
  const blockId = raw.startsWith('#') ? raw.slice(1) : raw;
  return REPORT_ANCHOR_PATTERN.test(blockId) ? { blockId } : null;
}

export function parseEntityLink(destination: string): Readonly<{ id: string }> | null {
  if (!destination.startsWith(ENTITY_LINK_PREFIX)) return null;
  const raw = destination.slice(ENTITY_LINK_PREFIX.length).trim();
  if (raw === '') return null;
  try {
    const id = decodeURIComponent(raw);
    return id.trim() === '' ? null : { id };
  } catch {
    return { id: raw };
  }
}

/** Single parser for all Perga reference destinations, delegating to each owning parser. */
export function parsePergaRef(destination: string): PergaRef | null {
  const shorthand = parseReportShorthandLink(destination);
  if (shorthand !== null) return { kind: 'report', blockId: shorthand.blockId };

  const report = parseReportLink(destination);
  if (report !== null) {
    return report.blockId === null
      ? { kind: 'report', trackId: report.trackId }
      : { kind: 'report', trackId: report.trackId, blockId: report.blockId };
  }

  const session = parseSessionLink(destination);
  if (session !== null) return { kind: 'session', ...session };

  const source = parseReportSourceLink(destination);
  if (source !== null) {
    return source.quoteId === null
      ? { kind: 'source', sourceId: source.sourceId, destination: source.destination }
      : { kind: 'source', sourceId: source.sourceId, quoteId: source.quoteId, destination: source.destination };
  }

  const entity = parseEntityLink(destination);
  if (entity !== null) return { kind: 'entity', id: entity.id };

  const file = parseReportFileLink(destination);
  if (file !== null) return { kind: 'file', ...file };

  return null;
}

function escapeMarkdownParentheses(value: string): string {
  return value.replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29'));
}

function encodeDestinationPath(path: string): string {
  return path.replace(/[\s#?()%]/g, (ch) => (ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch)));
}

export function formatPergaRefDestination(ref: PergaRef): string {
  switch (ref.kind) {
    case 'report':
      if (ref.trackId !== undefined && ref.trackId !== '') {
        return `${escapeMarkdownParentheses(trackReportLinkUrl(ref.trackId))}${ref.blockId ? `#${ref.blockId}` : ''}`;
      }
      return `${REPORT_SHORTHAND_PREFIX}${ref.blockId ?? ''}`;
    case 'file': {
      const encoded = encodeDestinationPath(ref.path);
      const formattedLine = formatFileLine(ref);
      if (formattedLine === undefined) return encoded;
      const hashRange = ref.endLine !== undefined && ref.line !== undefined && ref.endLine > ref.line
        ? `L${ref.line}-L${ref.endLine}`
        : `L${ref.line}`;
      return `${encoded}#${hashRange}`;
    }
    case 'source':
      return ref.destination;
    case 'session':
      return sessionLinkUrl(ref.sessionId);
    case 'entity':
      return `${ENTITY_LINK_PREFIX}${escapeMarkdownParentheses(encodeURIComponent(ref.id))}`;
  }
}

export function pergaRefKey(ref: PergaRef): string {
  const dest = formatPergaRefDestination(ref);
  const quote = 'quote' in ref && ref.quote !== undefined ? compactRefQuote(ref.quote) : '';
  const heading = ref.kind === 'report' && ref.heading !== undefined ? normalizeRefText(ref.heading) : '';
  if (heading !== '') return JSON.stringify([ref.kind, dest, quote, heading]);
  return `${ref.kind}:${dest}:${quote}`;
}

function fileBasename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? path : path.slice(slash + 1) || path;
}

function fileDirectoryHint(path: string): string | undefined {
  const slash = path.lastIndexOf('/');
  return slash <= 0 ? undefined : path.slice(0, slash);
}

/** Pure presentational projection for UI chips without coupling UI primitives to domain logic. */
export function describePergaRef(ref: PergaRef): PergaRefSummary {
  const id = pergaRefKey(ref);
  switch (ref.kind) {
    case 'report': {
      const blockLabel = ref.blockId !== undefined && ref.blockId !== '' ? `#${ref.blockId}` : undefined;
      const heading = ref.heading?.trim();
      const label = heading && heading !== '' ? heading : blockLabel ?? 'Report';
      const meta = heading && blockLabel ? blockLabel : 'Report';
      return { id, tone: 'report', label, meta, quote: ref.quote ? compactRefQuote(ref.quote) : undefined };
    }
    case 'file': {
      const label = fileBasename(ref.path);
      const lineText = formatFileLine(ref);
      const meta = lineText !== undefined
        ? (ref.endLine !== undefined && ref.line !== undefined && ref.endLine > ref.line
            ? `L${ref.line}–${ref.endLine}`
            : `L${ref.line}`)
        : fileDirectoryHint(ref.path);
      return { id, tone: 'file', label, meta, quote: ref.quote ? compactRefQuote(ref.quote) : undefined };
    }
    case 'source': {
      const label = ref.label?.trim() || ref.sourceId || ref.destination;
      const meta = ref.quoteId !== undefined ? `#${ref.quoteId}` : 'Source';
      return { id, tone: 'source', label, meta };
    }
    case 'session': {
      const label = ref.label?.trim() || ref.sessionId;
      return { id, tone: 'session', label, meta: 'Conversation', quote: ref.quote ? compactRefQuote(ref.quote) : undefined };
    }
    case 'entity': {
      const label = ref.label?.trim() || ref.id;
      return { id, tone: 'entity', label, meta: 'Entity', quote: ref.quote ? compactRefQuote(ref.quote) : undefined };
    }
  }
}

function sanitizeMarkdownLabel(label: string): string {
  return label.replace(/[\r\n]+/g, ' ').replace(/[[\]]/g, '').trim() || 'Ref';
}

function refSerializationLabel(ref: PergaRef): string {
  const summary = describePergaRef(ref);
  if (ref.kind === 'report') {
    return ref.heading && ref.blockId ? `${ref.heading} · #${ref.blockId}` : summary.label;
  }
  if (ref.kind === 'file') {
    const lineText = formatFileLine(ref);
    return lineText === undefined ? summary.label : `${summary.label}:${lineText}`;
  }
  return summary.label;
}

/**
 * Serializes attached refs as leading Markdown blockquotes with canonical Perga destinations.
 * Readable directly by agents and round-tripped back into interactive chips by `parseMessageWithRefs`.
 */
export function serializeMessageWithRefs(refs: readonly PergaRef[], body: string): string {
  if (refs.length === 0) return body;
  const header = refs.map((ref) => {
    const label = sanitizeMarkdownLabel(refSerializationLabel(ref));
    const destination = formatPergaRefDestination(ref);
    const quote = 'quote' in ref && ref.quote !== undefined ? compactRefQuote(ref.quote) : '';
    return quote === ''
      ? `> [${label}](${destination})`
      : `> [${label}](${destination}) ${JSON.stringify(quote)}`;
  }).join('\n');
  const trimmedBody = body.trim();
  return trimmedBody === '' ? header : `${header}\n\n${body}`;
}

export type ParsedMessageRefs = Readonly<{
  refs: readonly PergaRef[];
  body: string;
}>;

function extractReportHeadingFromLabel(label: string, blockId: string | undefined): string | undefined {
  const trimmed = label.trim();
  if (trimmed === '' || trimmed === 'Report') return undefined;
  if (blockId !== undefined) {
    const suffix = ` · #${blockId}`;
    if (trimmed.endsWith(suffix)) {
      const heading = trimmed.slice(0, -suffix.length).trim();
      return heading === '' ? undefined : heading;
    }
    if (trimmed === `#${blockId}`) return undefined;
  }
  return trimmed;
}

/** Parses leading serialized Perga refs from an outgoing user message while leaving ordinary text intact. */
export function parseMessageWithRefs(text: string): ParsedMessageRefs {
  if (!text.startsWith('> [')) return { refs: EMPTY_REFS, body: text };
  const lines = text.split(/\r?\n/);
  const refs: PergaRef[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const line = lines[cursor];
    if (line === undefined) break;
    const match = LEADING_REF_LINE.exec(line);
    if (match === null) break;
    const label = match[1] ?? '';
    const destination = match[2] ?? '';
    const rawQuote = match[3];
    const parsed = parsePergaRef(destination);
    if (parsed === null || (parsed.kind === 'source' && parsed.sourceId === null)) break;
    // Avoid hijacking ordinary user blockquotes whose link destination is a bare word like `(notes)`.
    if (
      parsed.kind === 'file'
      && parsed.line === undefined
      && !parsed.path.includes('/')
      && !FILE_EXTENSION_PATTERN.test(parsed.path)
    ) {
      break;
    }

    let quote: string | undefined;
    if (rawQuote !== undefined) {
      try {
        const decoded: unknown = JSON.parse(rawQuote);
        if (typeof decoded === 'string' && decoded.trim() !== '') quote = decoded;
      } catch {
        break;
      }
    }

    if (parsed.kind === 'report') {
      const heading = extractReportHeadingFromLabel(label, parsed.blockId);
      refs.push({
        ...parsed,
        ...(heading !== undefined ? { heading } : {}),
        ...(quote !== undefined ? { quote } : {}),
      });
    } else if (parsed.kind === 'file') {
      refs.push({ ...parsed, ...(quote !== undefined ? { quote } : {}) });
    } else if (parsed.kind === 'entity' || parsed.kind === 'session') {
      const cleanLabel = label.trim();
      const id = parsed.kind === 'entity' ? parsed.id : parsed.sessionId;
      refs.push({
        ...parsed,
        ...(cleanLabel !== '' && cleanLabel !== id ? { label: cleanLabel } : {}),
        ...(quote !== undefined ? { quote } : {}),
      });
    } else {
      const cleanLabel = label.trim();
      refs.push({
        ...parsed,
        ...(cleanLabel !== '' && cleanLabel !== parsed.sourceId ? { label: cleanLabel } : {}),
      });
    }
    cursor += 1;
  }

  if (refs.length === 0) return { refs: EMPTY_REFS, body: text };

  // Consume a single blank separator line between leading refs and user message body.
  if (cursor < lines.length && lines[cursor]?.trim() === '') cursor += 1;
  return { refs, body: lines.slice(cursor).join('\n') };
}
