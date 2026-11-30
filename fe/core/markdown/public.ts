import { LinkifyIt } from 'linkify-it';
import type { Parent, RootContent } from 'mdast';
import { fromMarkdown, type Transform } from 'mdast-util-from-markdown';
import type { Construct, Event, State, Token, TokenizeContext } from 'micromark-util-types';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type {} from 'micromark-extension-gfm-autolink-literal';
import type {} from 'micromark-extension-gfm-strikethrough';
import { mathFromMarkdown } from 'mdast-util-math';
import { math } from 'micromark-extension-math';

export type MarkdownDepth = 1 | 2 | 3 | 4 | 5 | 6;
export type MarkdownPosition = Readonly<{
  start: Readonly<{ line: number; column: number; offset: number }>;
  end: Readonly<{ offset: number }>;
}>;
type Positioned<T> = Readonly<T & { position: MarkdownPosition }>;

export type NormalizedText = Positioned<{ type: 'text'; value: string }>;
export type NormalizedInlineCode = Positioned<{ type: 'inlineCode'; value: string }>;
export type NormalizedInlineMath = Positioned<{ type: 'inlineMath'; value: string }>;
export type NormalizedMath = Positioned<{ type: 'math'; value: string }>;
export type NormalizedImage = Positioned<{
  type: 'image'; alt: string; destination: string; title: string | null; referenceSource?: string;
}>;
export type NormalizedLink = Positioned<{
  type: 'link';
  destination: string;
  title: string | null;
  children: readonly NormalizedInline[];
  referenceSource?: string;
}>;
export type NormalizedDelete = Positioned<{ type: 'delete'; children: readonly NormalizedInline[] }>;
export type NormalizedEmphasis = Positioned<{ type: 'emphasis'; children: readonly NormalizedInline[] }>;
export type NormalizedStrong = Positioned<{ type: 'strong'; children: readonly NormalizedInline[] }>;
export type NormalizedBreak = Positioned<{ type: 'break' }>;
export type NormalizedHtml = Positioned<{ type: 'html'; value: string }>;
export type NormalizedInline =
  | NormalizedText
  | NormalizedInlineCode
  | NormalizedInlineMath
  | NormalizedImage
  | NormalizedLink
  | NormalizedDelete
  | NormalizedEmphasis
  | NormalizedStrong
  | NormalizedBreak
  | NormalizedHtml;

export type NormalizedHeading = Readonly<{
  type: 'heading';
  depth: MarkdownDepth;
  children: readonly NormalizedInline[];
  position: MarkdownPosition;
}>;
export type NormalizedParagraph = Positioned<{ type: 'paragraph'; children: readonly NormalizedInline[] }>;
export type NormalizedCode = Positioned<{ type: 'code'; language: string | null; meta: string | null; value: string }>;
export type NormalizedBlockquote = Positioned<{ type: 'blockquote'; children: readonly NormalizedBlock[] }>;
export type NormalizedListItem = Positioned<{
  type: 'listItem';
  checked: boolean | null;
  children: readonly NormalizedBlock[];
}>;
export type NormalizedList = Positioned<{
  type: 'list';
  ordered: boolean;
  start: number | null;
  spread: boolean;
  children: readonly NormalizedListItem[];
}>;
export type NormalizedTableCell = Positioned<{ type: 'tableCell'; children: readonly NormalizedInline[] }>;
export type NormalizedTableRow = Positioned<{ type: 'tableRow'; children: readonly NormalizedTableCell[] }>;
export type NormalizedTable = Positioned<{
  type: 'table';
  align: readonly ('left' | 'right' | 'center' | null)[];
  children: readonly NormalizedTableRow[];
}>;
export type NormalizedThematicBreak = Positioned<{ type: 'thematicBreak' }>;
export type NormalizedBlock =
  | NormalizedHeading
  | NormalizedParagraph
  | NormalizedCode
  | NormalizedMath
  | NormalizedBlockquote
  | NormalizedList
  | NormalizedHtml
  | NormalizedTable
  | NormalizedThematicBreak;

export type MarkdownDiagnostic = Readonly<{
  kind: 'malformed' | 'unsafe-raw-html' | 'limit-exceeded';
  message: string;
  line: number;
}>;

export type NormalizedMarkdownAst = Readonly<{
  type: 'root';
  dialect: 'gfm';
  sourceLines: readonly string[];
  children: readonly NormalizedBlock[];
  diagnostics: readonly MarkdownDiagnostic[];
  position: MarkdownPosition;
}>;

export type MarkdownParseFailure = Readonly<{
  kind: 'markdown-parse';
  message: string;
  diagnostics: readonly MarkdownDiagnostic[];
  cause?: unknown;
}>;
export type MarkdownParseResult =
  | Readonly<{ status: 'ready'; value: NormalizedMarkdownAst }>
  | Readonly<{ status: 'failed'; error: MarkdownParseFailure }>;

/** The file viewer omits headings whose normalized label is empty, matching its legacy TOC. */
export type TextPolicy = 'heading-label' | 'non-empty-heading-label';

export type HeadingIdInput<Context> = Readonly<{
  heading: NormalizedHeading;
  globalOrdinal: number;
  localOrdinal: number;
  context: Context;
}>;
export type HeadingIdPolicy<Context> = Readonly<{
  version: 1;
  createId(input: HeadingIdInput<Context>): string;
}>;
export type HeadingOutline = Readonly<{
  depth: MarkdownDepth;
  id: string;
  text: string;
  globalOrdinal: number;
  localOrdinal: number;
  position: MarkdownPosition;
}>;
export type OutlineInput<Context> = Readonly<{ context: Context; ast: NormalizedMarkdownAst }>;
export type ExtractOutlineOptions<Context> = Readonly<{
  maxDepth: MarkdownDepth;
  headingId: HeadingIdPolicy<Context>;
  textPolicy: TextPolicy;
  referenceText: 'visible' | 'source';
  traversal: 'recursive' | 'line-level';
}>;

export const REPORT_MAX_DEPTH = 2 as const;
export const FILE_VIEWER_MAX_DEPTH = 4 as const;
export const reportHeadingIdPolicy: HeadingIdPolicy<Readonly<{ blockId: string }>> = Object.freeze({
  version: 1,
  createId: ({ context, localOrdinal }) => `${context.blockId}-h${localOrdinal + 1}`,
});
export const fileViewerHeadingIdPolicy: HeadingIdPolicy<undefined> = Object.freeze({
  version: 1,
  createId: ({ globalOrdinal }) => `md-h-${globalOrdinal}`,
});

export type SanitizeAstPolicy = Readonly<{ rawHtml: 'drop' | 'literal' }>;
export type SafeInline =
  | NormalizedText
  | NormalizedInlineCode
  | NormalizedInlineMath
  | NormalizedImage
  | NormalizedBreak
  | Positioned<{
    type: 'link'; destination: string; title: string | null; children: readonly SafeInline[]; referenceSource?: string;
  }>
  | Positioned<{ type: 'delete' | 'emphasis' | 'strong'; children: readonly SafeInline[] }>;
export type SafeBlock =
  | Positioned<{ type: 'heading'; depth: MarkdownDepth; children: readonly SafeInline[] }>
  | Positioned<{ type: 'paragraph'; children: readonly SafeInline[] }>
  | NormalizedCode
  | NormalizedMath
  | Positioned<{ type: 'blockquote'; children: readonly SafeBlock[] }>
  | Positioned<{
    type: 'list'; ordered: boolean; start: number | null; spread: boolean;
    children: readonly Positioned<{ type: 'listItem'; checked: boolean | null; children: readonly SafeBlock[] }>[];
  }>
  | Positioned<{
    type: 'table'; align: readonly ('left' | 'right' | 'center' | null)[];
    children: readonly Positioned<{
      type: 'tableRow';
      children: readonly Positioned<{ type: 'tableCell'; children: readonly SafeInline[] }>[];
    }>[];
  }>
  | NormalizedThematicBreak;
export type SafeMarkdownAst = Readonly<{
  type: 'root';
  dialect: 'gfm';
  sourceLines: readonly string[];
  children: readonly SafeBlock[];
  diagnostics: readonly MarkdownDiagnostic[];
  position: MarkdownPosition;
}>;

type MdNode = Readonly<{
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  title?: string | null;
  lang?: string | null;
  meta?: string | null;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  spread?: boolean;
  checked?: boolean | null;
  align?: readonly ('left' | 'right' | 'center' | null)[];
  identifier?: string;
  label?: string | null;
  referenceType?: 'shortcut' | 'collapsed' | 'full';
  children?: readonly MdNode[];
  position?: Readonly<{
    start: Readonly<{ line: number; column?: number; offset?: number }>;
    end: Readonly<{ offset?: number }>;
  }>;
}>;

function positionOf(node: MdNode): MarkdownPosition {
  return {
    start: {
      line: node.position?.start.line ?? 1,
      column: node.position?.start.column ?? 1,
      offset: node.position?.start.offset ?? 0,
    },
    end: { offset: node.position?.end.offset ?? node.position?.start.offset ?? 0 },
  };
}

type Definition = Readonly<{ destination: string; title: string | null }>;

function normalizeInline(node: MdNode, definitions: ReadonlyMap<string, Definition>): NormalizedInline | null {
  switch (node.type) {
    case 'text': return { type: 'text', value: node.value ?? '', position: positionOf(node) };
    case 'inlineCode': return { type: 'inlineCode', value: node.value ?? '', position: positionOf(node) };
    case 'inlineMath': return { type: 'inlineMath', value: node.value ?? '', position: positionOf(node) };
    case 'image': return { type: 'image', alt: node.alt ?? '', destination: node.url ?? '', title: node.title ?? null, position: positionOf(node) };
    case 'link': return { type: 'link', destination: node.url ?? '', title: node.title ?? null, children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'linkReference': {
      const definition = definitions.get(node.identifier ?? '');
      // micromark currently emits undefined references as text; retain this fail-soft guard for parser-extension drift.
      if (definition === undefined) return { type: 'text', value: referenceLiteral(node), position: positionOf(node) };
      return {
        type: 'link', ...definition, children: normalizeInlines(node.children, definitions),
        referenceSource: referenceLiteral(node), position: positionOf(node),
      };
    }
    case 'imageReference': {
      const definition = definitions.get(node.identifier ?? '');
      // micromark currently emits undefined references as text; retain this fail-soft guard for parser-extension drift.
      if (definition === undefined) return { type: 'text', value: `!${referenceLiteral(node)}`, position: positionOf(node) };
      return {
        type: 'image', alt: node.alt ?? '', ...definition, referenceSource: `!${referenceLiteral(node)}`, position: positionOf(node),
      };
    }
    case 'delete': return { type: 'delete', children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'emphasis': return { type: 'emphasis', children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'strong': return { type: 'strong', children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'break': return { type: 'break', position: positionOf(node) };
    case 'html': return { type: 'html', value: node.value ?? '', position: positionOf(node) };
    default: return null;
  }
}

function referenceLiteral(node: MdNode): string {
  const inlineLiteral = (child: MdNode): string => child.value ?? child.alt
    ?? child.children?.map(inlineLiteral).join('') ?? '';
  const label = node.alt ?? node.children?.map(inlineLiteral).join('') ?? '';
  if (node.referenceType === 'shortcut') return `[${label}]`;
  if (node.referenceType === 'collapsed') return `[${label}][]`;
  return `[${label}][${node.label ?? node.identifier ?? ''}]`;
}

function normalizeInlines(nodes: readonly MdNode[] | undefined, definitions: ReadonlyMap<string, Definition>): readonly NormalizedInline[] {
  return (nodes ?? []).flatMap((node) => {
    const normalized = normalizeInline(node, definitions);
    return normalized === null ? [] : [normalized];
  });
}

function normalizeBlock(node: MdNode, definitions: ReadonlyMap<string, Definition>): NormalizedBlock | null {
  switch (node.type) {
    case 'heading':
      return { type: 'heading', depth: node.depth as MarkdownDepth, children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'paragraph': return { type: 'paragraph', children: normalizeInlines(node.children, definitions), position: positionOf(node) };
    case 'code': return { type: 'code', language: node.lang ?? null, meta: node.meta ?? null, value: node.value ?? '', position: positionOf(node) };
    case 'math': return { type: 'math', value: node.value ?? '', position: positionOf(node) };
    case 'blockquote': return { type: 'blockquote', children: normalizeBlocks(node.children, definitions), position: positionOf(node) };
    case 'list': return {
      type: 'list', ordered: node.ordered ?? false, start: node.start ?? null, spread: node.spread ?? false,
      position: positionOf(node), children: (node.children ?? []).flatMap((child) => {
        const item = normalizeListItem(child, definitions);
        return item === null ? [] : [item];
      }),
    };
    case 'html': return { type: 'html', value: node.value ?? '', position: positionOf(node) };
    case 'table': return {
      type: 'table', align: node.align ?? [],
      position: positionOf(node), children: (node.children ?? []).map((row) => ({
        type: 'tableRow',
        position: positionOf(row), children: (row.children ?? []).map((cell) => ({ type: 'tableCell', children: normalizeInlines(cell.children, definitions), position: positionOf(cell) })),
      })),
    };
    case 'thematicBreak': return { type: 'thematicBreak', position: positionOf(node) };
    default: return null;
  }
}

function normalizeListItem(node: MdNode, definitions: ReadonlyMap<string, Definition>): NormalizedListItem | null {
  if (node.type !== 'listItem') return null;
  return { type: 'listItem', checked: node.checked ?? null, children: normalizeBlocks(node.children, definitions), position: positionOf(node) };
}

function normalizeBlocks(nodes: readonly MdNode[] | undefined, definitions: ReadonlyMap<string, Definition>): readonly NormalizedBlock[] {
  return (nodes ?? []).flatMap((node) => {
    const normalized = normalizeBlock(node, definitions);
    return normalized === null ? [] : [normalized];
  });
}

type Fence = Readonly<{ marker: string; size: number }>;

function openingFence(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (match === null) return null;
  const run = match[1] ?? '';
  const info = line.slice(match[0].length);
  if (run.startsWith('`') && info.includes('`')) return null;
  return { marker: run[0] ?? '`', size: run.length };
}

function closesFence(line: string, openFence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  const run = match?.[1] ?? '';
  return run[0] === openFence.marker && run.length >= openFence.size
    && /^\s*$/.test(match === null ? '' : line.slice(match[0].length));
}

type HtmlBlock = Readonly<{ ends(line: string): boolean }>;

function htmlBlockStart(line: string): HtmlBlock | null {
  const start = /^ {0,3}/.exec(line)?.[0].length ?? 0;
  const content = line.slice(start);
  const rawTag = /^<(script|pre|style)(?:\s|>|$)/i.exec(content)?.[1];
  if (rawTag !== undefined) return { ends: (candidate) => new RegExp(`</${rawTag}\\s*>`, 'i').test(candidate) };
  if (content.startsWith('<!--')) return { ends: (candidate) => candidate.includes('-->') };
  if (content.startsWith('<?')) return { ends: (candidate) => candidate.includes('?>') };
  if (/^<!\[CDATA\[/i.test(content)) return { ends: (candidate) => candidate.includes(']]>') };
  if (/^<![A-Za-z]/.test(content)) return { ends: (candidate) => candidate.includes('>') };
  if (/^<\/?[A-Za-z]/.test(content)) {
    return { ends: (candidate) => /^\s*$/.test(candidate) };
  }
  return null;
}

function diagnosticsFor(lines: readonly string[], root: MdNode): readonly MarkdownDiagnostic[] {
  const diagnostics: MarkdownDiagnostic[] = [];
  let openFence: Readonly<{ marker: string; size: number; line: number }> | null = null;
  for (const [index, line] of lines.entries()) {
    if (openFence !== null) {
      if (closesFence(line, openFence)) openFence = null;
      continue;
    }
    const fence = openingFence(line);
    if (fence !== null) {
      openFence = { ...fence, line: index + 1 };
      continue;
    }
    const atx = /^ {0,3}(#{7,})(?:\s+|$)/.exec(line);
    if (atx !== null) diagnostics.push({ kind: 'malformed', message: 'ATX heading depth exceeds six', line: index + 1 });
    const quoteDepth = /^(?:>\s*)+/.exec(line)?.[0].split('>').length ?? 1;
    if (quoteDepth - 1 > 64) diagnostics.push({ kind: 'limit-exceeded', message: 'Block nesting exceeds 64 levels', line: index + 1 });
    const possibleDelimiter = lines[index + 1] ?? '';
    const tableShaped = line.includes('|') && possibleDelimiter.includes('|')
      && possibleDelimiter.includes('-') && /^[\s|:-]+$/.test(possibleDelimiter);
    if (tableShaped) {
      const headerCells = line.replace(/^\s*\||\|\s*$/g, '').split('|');
      const delimiterCells = possibleDelimiter.replace(/^\s*\||\|\s*$/g, '').split('|');
      const validDelimiter = delimiterCells.length === headerCells.length
        && delimiterCells.length > 0 && delimiterCells.every((cell) => /^\s*:?-+:?\s*$/.test(cell));
      if (!validDelimiter) diagnostics.push({ kind: 'malformed', message: 'Malformed GFM table delimiter', line: index + 2 });
    }
  }
  if (openFence !== null) diagnostics.push({ kind: 'malformed', message: 'Unclosed fenced code block', line: openFence.line });
  const visitHtml = (node: MdNode): void => {
    if (node.type === 'html') {
      diagnostics.push({
        kind: 'unsafe-raw-html', message: 'Raw HTML requires sanitization', line: node.position?.start.line ?? 1,
      });
    }
    for (const child of node.children ?? []) visitHtml(child);
  };
  visitHtml(root);
  return diagnostics;
}

const MAX_MARKDOWN_SOURCE_LENGTH = 2_000_000;
const MAX_MARKDOWN_NESTING_DEPTH = 64;

function inputLimitDiagnostic(markdown: string, lines: readonly string[]): MarkdownDiagnostic | null {
  if (markdown.length > MAX_MARKDOWN_SOURCE_LENGTH) {
    return { kind: 'limit-exceeded', message: 'Markdown source exceeds 2000000 characters', line: 1 };
  }
  let openFence: Readonly<{ marker: string; size: number }> | null = null;
  let htmlBlock: HtmlBlock | null = null;
  for (const [index, line] of lines.entries()) {
    if (htmlBlock !== null) {
      if (htmlBlock.ends(line)) htmlBlock = null;
    } else {
      const startedHtmlBlock = htmlBlockStart(line);
      if (startedHtmlBlock !== null) {
        htmlBlock = startedHtmlBlock.ends(line) ? null : startedHtmlBlock;
      }
    }
    if (openFence !== null) {
      if (closesFence(line, openFence)) openFence = null;
      continue;
    }
    const fence = htmlBlock === null ? openingFence(line) : null;
    if (fence !== null) {
      openFence = fence;
      continue;
    }
    let indentation = 0;
    let contentOffset = 0;
    while (contentOffset < line.length) {
      if (line[contentOffset] === ' ') indentation += 1;
      else if (line[contentOffset] === '\t') indentation += 4 - (indentation % 4);
      else break;
      contentOffset += 1;
    }
    const content = line.slice(contentOffset);
    const listMarker = /^(?:[-+*]|\d+[.)])\s/.test(content);
    const quoteDepth = (content.match(/^(?:>\s*)+/)?.[0].match(/>/g) ?? []).length;
    const listDepth = listMarker ? Math.floor(indentation / 2) + 1 : 0;
    if (quoteDepth + listDepth > MAX_MARKDOWN_NESTING_DEPTH) {
      return { kind: 'limit-exceeded', message: 'Block nesting exceeds 64 levels', line: index + 1 };
    }
  }
  return null;
}

function isInvalidInlineMath(source: string, start: number, end: number, boundaries: readonly (readonly [number, number])[] = []): boolean {
  const raw = source.slice(start, end);
  return raw.startsWith('$') && !raw.startsWith('$$') && (
    /\s/.test(raw[1] ?? '') || /\s/.test(raw[raw.length - 2] ?? '')
    || /\d/.test(source[start - 1] ?? '') || /\d/.test(source[end] ?? '') || raw.includes('\n')
    || boundaries.some(([bStart, bEnd]) => (start < bStart && end > bStart) || (start < bEnd && end > bEnd))
  );
}

const wwwPrefixLength = 'www.'.length;

function webLinkifier(): LinkifyIt {
  return new LinkifyIt({ fuzzyEmail: false, urlAuth: true }).add('www.', {
    // WWW literals have a prefix but no scheme. The library's relative URL
    // validator accepts a hostname at an offset and applies the same path rules.
    validate: (text, offset, linkify) => Math.max(0, linkify.testSchemaAt(text, '//', offset - wwwPrefixLength) - wwwPrefixLength),
  });
}

function isNonAsciiPunctuation(code: number | null | undefined): boolean {
  return code != null && code > 127 && /\p{P}/u.test(String.fromCodePoint(code));
}

function insideOpenLabel(events: Event[], checked: WeakMap<Token, Token | null>): boolean {
  const last = events.at(-1)?.[1];
  if (last === undefined) return false;
  let open = null;
  for (let index = events.length - 1; index >= 0; index--) {
    const [kind, token] = events[index];
    const cached = checked.get(token);
    if (cached === null || (cached !== undefined && !cached._balanced)) {
      open = cached;
      break;
    }
    if (kind === 'exit' && (token.type === 'link' || token.type === 'image')) {
      // Label resolution moves the already-parsed label events inside this
      // media token. Ignore their cached openers when inspecting outer text.
      while (--index > 0 && events[index][1] !== token) { /* skip label */ }
    } else if ((token.type === 'labelLink' || token.type === 'labelImage') && !token._balanced) {
      open = token;
      break;
    }
  }
  checked.set(last, open);
  return open !== null;
}

function nativeDelimiter(context: TokenizeContext, code: number): Construct | undefined {
  const entry = context.parser.constructs.text[code];
  return (Array.isArray(entry) ? entry : [entry]).find(construct => (
    construct?.name === 'attention' || construct?.name === 'strikethrough'
  ));
}

type Delimiter = { key: string; token: Token };

type DelimiterPrefix = {
  eventCount: number;
  firstDelimiter?: 'attention' | 'strikethrough';
  pending: Map<string, Token[]>;
  deferredOpeners: Set<number>;
  deferred: { delimiters: Delimiter[]; hasCloser: boolean }[];
};

function resolveDelimiterBatch(context: TokenizeContext, prefix: DelimiterPrefix, added: Delimiter[]) {
  const attention = nativeDelimiter(context, '*'.charCodeAt(0))?.resolveAll;
  const strikethrough = nativeDelimiter(context, '~'.charCodeAt(0))?.resolveAll;
  const resolvers = prefix.firstDelimiter === 'attention' ? [attention, strikethrough] : [strikethrough, attention];
  const firstAdded = added[0].token.start.offset;
  const selected = new Map<string, number>();

  for (;;) {
    const previous = [...selected].flatMap(([key, count]) =>
      (prefix.pending.get(key) ?? []).slice(-count).map(token => ({ key, token })),
    );
    previous.sort((left, right) => left.token.start.offset - right.token.start.offset);
    const originals = new Map<Token, Delimiter>();
    let events: Event[] = previous.concat(added).flatMap(delimiter => {
      const copy = { ...delimiter.token };
      originals.set(copy, delimiter);
      return [['enter', copy, context], ['exit', copy, context]];
    });
    for (const resolve of resolvers) events = resolve?.(events, context) ?? events;

    let depth = 0;
    let coveredFrom = Infinity;
    const closed = new Map<number, number>();
    const earlierScopes: Token[] = [];
    const openers: Delimiter[] = [];
    for (const [index, [kind, token]] of events.entries()) {
      if (token.type === 'emphasis' || token.type === 'strong' || token.type === 'strikethrough') {
        depth += kind === 'enter' ? 1 : -1;
        const earlier = (token.type === 'strikethrough') === (prefix.firstDelimiter === 'strikethrough');
        if (kind === 'enter' && earlier && token.start.offset >= (earlierScopes.at(-1)?.end.offset ?? 0)) {
          earlierScopes.push(token);
        }
        if (kind === 'exit') {
          const closer = events[index - 1][1];
          closed.set(closer.start.offset, closer.end.offset);
          // A pair reaching into the previous prefix hides other openers
          // inside it, including those in buckets we did not need to read.
          if (closer.start.offset >= firstAdded) coveredFrom = Math.min(coveredFrom, token.start.offset);
        }
      }
      const original = originals.get(token);
      if (depth === 0 && kind === 'enter' && token._open && original && token.type === 'data') {
        openers.push({ key: original.key, token: { ...token, type: original.token.type } });
      }
    }

    // Completed local pairs cannot use earlier openers. Only widen the
    // snapshot for a marker whose new closer was not fully used as a closer.
    const widen = new Set<string>();
    let scopeIndex = 0;
    for (const { key, token } of added) {
      if (!token._close || (selected.get(key) ?? 0) >= (prefix.pending.get(key)?.length ?? 0)) continue;
      let scope = earlierScopes[scopeIndex];
      while (scope && scope.end.offset <= token.start.offset) scope = earlierScopes[++scopeIndex];
      const later = (token.type === 'strikethroughSequenceTemporary') !== (prefix.firstDelimiter === 'strikethrough');
      // The first resolver already isolated this later delimiter inside a
      // completed span. No opener outside that span can affect the prefix.
      if (later && scope && scope.start.offset <= token.start.offset && token.end.offset <= scope.end.offset) continue;
      let offset = token.start.offset;
      while (offset < token.end.offset) {
        const end = closed.get(offset);
        if (end === undefined) {
          widen.add(key);
          break;
        }
        offset = end;
      }
    }
    if (widen.size > 0) {
      for (const key of widen) {
        const count = selected.get(key) ?? 0;
        selected.set(key, Math.min(prefix.pending.get(key)?.length ?? 0, Math.max(1, count * 2)));
      }
      continue;
    }

    for (const [key, tokens] of prefix.pending) {
      tokens.length -= selected.get(key) ?? 0;
      while ((tokens.at(-1)?.start.offset ?? -1) >= coveredFrom) tokens.pop();
    }
    return openers;
  }
}

function openDelimiter(
  context: TokenizeContext,
  prefixes: WeakMap<TokenizeContext, DelimiterPrefix>,
  marker: number,
): string | undefined {
  let prefix = prefixes.get(context);
  if (prefix === undefined) {
    prefix = { eventCount: 0, pending: new Map(), deferredOpeners: new Set(), deferred: [] };
    prefixes.set(context, prefix);
  }

  // Read only new events, outside open labels. Resolved link/image labels
  // hide their raw delimiter tokens from their enclosing text scope.
  const added: Delimiter[] = [];
  let hasCloser = false;
  for (let index = prefix.eventCount; index < context.events.length; index++) {
    const [kind, token] = context.events[index];
    if (kind !== 'enter') continue;
    const attention = token.type === 'attentionSequence';
    const strikethrough = token.type === 'strikethroughSequenceTemporary';
    // Micromark registers each resolver on its first successful token.
    if (prefix.firstDelimiter === undefined) {
      if (attention || token.type === 'emphasisSequence' || token.type === 'strongSequence') {
        prefix.firstDelimiter = 'attention';
      } else if (strikethrough || token.type === 'strikethroughSequence') {
        prefix.firstDelimiter = 'strikethrough';
      }
    }
    if (attention || strikethrough) {
      const sequence = context.sliceSerialize(token);
      // Native strikethrough pairs equal-length sequences; attention can
      // pair different run lengths of the same character.
      added.push({ key: strikethrough ? sequence : sequence[0], token });
      if (token._open) prefix.deferredOpeners.add(sequence.charCodeAt(0));
      hasCloser ||= Boolean(token._close);
    }
  }
  prefix.eventCount = context.events.length;
  if (added.length > 0) prefix.deferred.push({ delimiters: added, hasCloser });
  const hasPendingOpener = [...prefix.pending].some(([key, tokens]) => key.charCodeAt(0) === marker && tokens.length > 0);
  if (!prefix.deferredOpeners.has(marker) && !hasPendingOpener) return undefined;

  // Preserve the parser's existing batch boundaries if a later URL needs
  // the deferred history. Without an opener we can leave the URL intact.
  for (const batch of prefix.deferred) {
    const openers = batch.hasCloser ? resolveDelimiterBatch(context, prefix, batch.delimiters) : batch.delimiters;
    for (const { key, token } of openers) {
      if (!token._open) continue;
      const tokens = prefix.pending.get(key);
      if (tokens === undefined) prefix.pending.set(key, [token]);
      else tokens.push(token);
    }
  }
  prefix.deferred.length = 0;
  prefix.deferredOpeners.clear();
  let opener: Token | undefined;
  for (const [key, tokens] of prefix.pending) {
    const tail = tokens.at(-1);
    if (tail && key.charCodeAt(0) === marker && (!opener || tail.start.offset > opener.start.offset)) opener = tail;
  }
  return opener && context.sliceSerialize(opener);
}

function bareLinkConstruct(source: string, linkify: LinkifyIt): Construct {
  const checkedLabels = new WeakMap<Token, Token | null>();
  const delimiterPrefixes = new WeakMap<TokenizeContext, DelimiterPrefix>();
  return {
    tokenize(effects, ok, nok) {
      const start = this.now().offset;
      const match = linkify.matchAtStart(source.slice(start));
      // Let native GFM handle ordinary links, including its trailing Markdown
      // markers. Only intervene at a Unicode punctuation boundary it misses.
      if (match === null || !isNonAsciiPunctuation(source.codePointAt(start + match.lastIndex))
        || insideOpenLabel(this.events, checkedLabels)) return nok;

      const marker = match.raw.charCodeAt(match.raw.length - 1);
      const delimiter = nativeDelimiter(this, marker);
      const opener = delimiter === undefined ? undefined : openDelimiter(this, delimiterPrefixes, marker);
      let end = start + match.lastIndex;
      const content = match.schema === 'www.' ? 'literalAutolinkWww' : 'literalAutolinkHttp';
      const consume: typeof ok = code => {
        if (this.now().offset === end) {
          effects.exit(content);
          effects.exit('literalAutolink');
          return ok(code);
        }
        if (code === null || code < 0) return nok(code);
        effects.consume(code);
        return consume;
      };
      const begin: State = code => {
        effects.enter('literalAutolink');
        effects.enter(content);
        return consume(code);
      };
      if (delimiter === undefined || !opener || !match.raw.endsWith(opener)) return begin;

      // Probe the real suffix with the native tokenizer. It determines
      // whether these characters can close in their actual source context.
      const closerStart = end - opener.length;
      return effects.check({
        partial: true,
        tokenize(probe, yes, no) {
          const read: State = code => {
            if (this.now().offset === closerStart) {
              probe.exit('data');
              return delimiter.tokenize.call(this, probe, next => {
                if (this.events.at(-1)?.[1]._close) end = closerStart;
                return yes(next);
              }, no)(code);
            }
            if (code === null || code < 0) return no(code);
            probe.consume(code);
            return read;
          };
          return code => {
            probe.enter('data');
            return read(code);
          };
        },
      }, begin, begin);
    },
  };
}

function adjustGfmFallbackLinks(linkify: LinkifyIt): Transform {
  function visit(node: RootContent): RootContent[] {
    if (node.type !== 'link') {
      if ('children' in node && node.type !== 'linkReference') visitChildren(node);
      return [node];
    }

    const label = node.children[0];
    if (node.position !== undefined || node.children.length !== 1 || label?.type !== 'text'
      || node.url.startsWith('mailto:')) return [node];

    // GFM may place several adjacent URLs in a single positionless link.
    const matches = (linkify.match(label.value) ?? []).filter(({ schema }) => (
      schema === 'www.' || schema === 'http:' || schema === 'https:'
    ));
    if (!matches.some(match => isNonAsciiPunctuation(label.value.codePointAt(match.lastIndex)))) return [node];
    const children: RootContent[] = [];
    let cursor = 0;
    for (const match of matches) {
      const www = match.schema === 'www.';
      if (match.index > cursor) children.push({ type: 'text', value: label.value.slice(cursor, match.index) });
      cursor = match.lastIndex;
      const value = match.raw;
      children.push({ type: 'link', title: null, url: www ? 'http://' + value : value, children: [{ type: 'text', value }] });
    }
    if (cursor < label.value.length) children.push({ type: 'text', value: label.value.slice(cursor) });
    return children;
  }

  function visitChildren(node: Parent): void {
    node.children = node.children.flatMap(visit);
  }

  return visitChildren;
}

function gfmOptions(source: string) {
  const nativeGfm = gfm();
  const linkify = webLinkifier();
  // Micromark reports offsets after omitting the leading BOM.
  const markdown = source.startsWith('\uFEFF') ? source.slice(1) : source;
  const autolink = bareLinkConstruct(markdown, linkify);
  const h = 'h'.charCodeAt(0);
  const w = 'w'.charCodeAt(0);

  function nativePrevious(code: number, name: string) {
    const entry = nativeGfm.text?.[code];
    return (Array.isArray(entry) ? entry : [entry]).find(construct => construct?.name === name)?.previous;
  }

  const httpPrevious = nativePrevious(h, 'protocolAutolink');
  const wwwPrevious = nativePrevious(w, 'wwwAutolink');
  const http: Construct = { ...autolink, previous(code) { return httpPrevious?.call(this, code) === true; } };
  const www: Construct = {
    ...autolink,
    previous(code) {
      if (wwwPrevious?.call(this, code)) return true;
      // Micromark reports UTF-16 code units. Recover a supplementary
      // punctuation character when the previous unit is its low surrogate.
      const point = code !== null && code >= 0xdc00 && code <= 0xdfff
        ? markdown.codePointAt(this.now().offset - 2) : code;
      return isNonAsciiPunctuation(point);
    },
  };
  return {
    extensions: [nativeGfm, { text: { ['H'.charCodeAt(0)]: http, [h]: http, ['W'.charCodeAt(0)]: www, [w]: www } }],
    mdastExtensions: [...gfmFromMarkdown(), { transforms: [adjustGfmFallbackLinks(linkify)] }],
  };
}

function mathExtension(source: string, boundaries: readonly (readonly [number, number])[]) {
  const extension = math();
  const base = extension.text?.[36];
  if (base !== undefined && 'tokenize' in base) {
    extension.text = { ...extension.text, 36: {
      ...base,
      tokenize(effects, ok, nok) {
        const startOffset = this.now().offset;
        return base.tokenize.call(this, effects, code => (
          isInvalidInlineMath(source, startOffset, this.now().offset, boundaries) ? nok(code) : ok(code)
        ), nok);
      },
    } };
  }
  return extension;
}

/** Reject currency-like dollar pairs without changing source offsets used by report anchors. */
function mathRoot(source: string): MdNode {
  const gfm = gfmOptions(source);
  const mdastExtensions = [...gfm.mdastExtensions, mathFromMarkdown()];
  if (!source.includes('$')) return fromMarkdown(source, {
    extensions: [...gfm.extensions, math()], mdastExtensions,
  }) as MdNode;
  const boundaries: [number, number][] = [];
  if (source.includes('[')) {
    // Resolve GFM boundaries on the original source so math cannot consume across them.
    const gfmRoot = fromMarkdown(source, gfm) as MdNode;
    const visit = (node: MdNode): void => {
      for (const child of node.children ?? []) visit(child);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      if (node.type === 'definition' || node.type === 'linkReference' || node.type === 'imageReference'
        || node.type === 'link' || node.type === 'image') {
        boundaries.push([start, end]);
        const firstChildStart = node.children?.[0]?.position?.start.offset;
        const lastChildEnd = node.children?.at(-1)?.position?.end.offset;
        if (firstChildStart !== undefined && lastChildEnd !== undefined) boundaries.push([firstChildStart, lastChildEnd]);
        if (node.referenceType === 'full' && node.label != null) {
          const openBracket = end - node.label.length - 2;
          boundaries.push([start, openBracket]);
        }
      }
    };
    visit(gfmRoot);
  }
  const root = fromMarkdown(source, {
    extensions: [...gfm.extensions, mathExtension(source, boundaries)], mdastExtensions,
  }) as MdNode;
  const restore = (node: MdNode): MdNode => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === 'paragraph' && node.children?.length === 1 && node.children[0]?.type === 'inlineMath'
      && start !== undefined && end !== undefined && /^\$\$(?!\$)[^\n]+\$\$[\t ]*$/.test(source.slice(start, end))) {
      const value = node.children[0].value;
      return { ...node, type: 'math', value, children: undefined };
    }
    // Keep the final AST guard for parser-extension drift.
    if (node.type === 'inlineMath' && start !== undefined && end !== undefined) {
      const raw = source.slice(start, end);
      if (isInvalidInlineMath(source, start, end)) return { ...node, type: 'text', value: raw };
    }
    return { ...node, children: node.children?.map(restore) };
  };
  return restore(root);
}

export function parse(markdown: string): MarkdownParseResult {
  const lines = markdown.length > MAX_MARKDOWN_SOURCE_LENGTH ? [] : markdown.replace(/\r\n?/g, '\n').split('\n');
  const limitDiagnostic = inputLimitDiagnostic(markdown, lines);
  if (limitDiagnostic !== null) {
    return {
      status: 'failed',
      error: { kind: 'markdown-parse', message: 'Markdown input exceeds normalization limits', diagnostics: [limitDiagnostic] },
    };
  }
  try {
    const root = mathRoot(markdown);
    const definitions = new Map<string, Definition>();
    const collectDefinitions = (node: MdNode): void => {
      if (node.type === 'definition' && node.identifier !== undefined) {
        if (!definitions.has(node.identifier)) {
          definitions.set(node.identifier, { destination: node.url ?? '', title: node.title ?? null });
        }
      }
      for (const child of node.children ?? []) collectDefinitions(child);
    };
    collectDefinitions(root);
    const value: NormalizedMarkdownAst = {
      type: 'root', dialect: 'gfm', children: normalizeBlocks(root.children, definitions),
      diagnostics: diagnosticsFor(lines, root), position: positionOf(root),
      sourceLines: lines,
    };
    return {
      status: 'ready',
      value,
    };
  } catch (cause) {
    return {
      status: 'failed', error: { kind: 'markdown-parse', message: 'Markdown normalization failed', diagnostics: [], cause },
    };
  }
}

function inlineText(nodes: readonly NormalizedInline[], referenceText: 'visible' | 'source'): string {
  return nodes.map((node) => {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') return node.value;
    if (node.type === 'image') return referenceText === 'source' && node.referenceSource !== undefined
      ? node.referenceSource : node.alt;
    if (node.type === 'break') return ' ';
    if (node.type === 'html') return '';
    if (node.type === 'link' && referenceText === 'source' && node.referenceSource !== undefined) {
      return node.referenceSource;
    }
    return inlineText(node.children, referenceText);
  }).join('').replace(/\s+/g, ' ').trim();
}

/** Plain visible body text for compact previews; headings and raw HTML are omitted. */
export function markdownExcerpt(markdown: string, readMarkdown: typeof parse = parse): string {
  const parsed = readMarkdown(markdown);
  if (parsed.status === 'failed') return '';
  const text = (nodes: readonly NormalizedBlock[]): string[] => nodes.flatMap(node => {
    if (node.type === 'paragraph') return [inlineText(node.children, 'visible')];
    if (node.type === 'code' || node.type === 'math') return [node.value];
    if (node.type === 'blockquote') return text(node.children);
    if (node.type === 'list') return node.children.flatMap(item => text(item.children));
    if (node.type === 'table') return node.children.flatMap(row => row.children.map(cell => inlineText(cell.children, 'visible')));
    return [];
  });
  return text(parsed.value.children).join(' ').replace(/\s+/g, ' ').trim();
}

export function extractOutline<Context>(
  inputs: readonly OutlineInput<Context>[],
  options: ExtractOutlineOptions<Context>,
): HeadingOutline[] {
  const outline: HeadingOutline[] = [];
  let globalOrdinal = 0;
  for (const { ast, context } of inputs) {
    const sourceLines = ast.sourceLines;
    let localOrdinal = 0;
    const visit = (nodes: readonly NormalizedBlock[]): void => {
      for (const node of nodes) {
        if (options.traversal === 'recursive' && node.type === 'blockquote') visit(node.children);
        if (node.type === 'list') for (const item of node.children) visit(item.children);
      if (node.type !== 'heading' || node.depth > options.maxDepth) continue;
      if (options.traversal === 'line-level') {
        const sourceLine = sourceLines?.[node.position.start.line - 1];
        if (sourceLine !== undefined && /^[ \t]*#/.test(sourceLine) && !/^ {0,3}#/.test(sourceLine)) continue;
      }
      const text = inlineText(node.children, options.referenceText);
      if (options.textPolicy === 'non-empty-heading-label' && text.length === 0) continue;
      const input = { heading: node, globalOrdinal, localOrdinal, context };
      outline.push({
        depth: node.depth, id: options.headingId.createId(input), text, globalOrdinal, localOrdinal, position: node.position,
      });
      globalOrdinal += 1;
      localOrdinal += 1;
      }
    }
    visit(ast.children);
  }
  return outline;
}

const PERGA_BLOCK_MARKER_PATTERN = /^<!--\s*perga:([A-Za-z0-9_-]+)(?:\s+rev=(\d+))?\s*-->$/;

function isPergaMarkerHtml(value: string): boolean {
  return PERGA_BLOCK_MARKER_PATTERN.test(value.trim());
}

function sanitizeInline(node: NormalizedInline, policy: SanitizeAstPolicy): SafeInline | null {
  if (node.type === 'html') {
    if (policy.rawHtml === 'drop' || isPergaMarkerHtml(node.value)) return null;
    return { type: 'text', value: node.value, position: node.position };
  }
  if (node.type === 'link' || node.type === 'delete' || node.type === 'emphasis' || node.type === 'strong') {
    return { ...node, children: node.children.flatMap((child) => {
      const safe = sanitizeInline(child, policy);
      return safe === null ? [] : [safe];
    }) };
  }
  return node;
}

function sanitizeBlock(node: NormalizedBlock, policy: SanitizeAstPolicy): SafeBlock | null {
  if (node.type === 'html') {
    if (policy.rawHtml === 'drop' || isPergaMarkerHtml(node.value)) return null;
    return {
      type: 'paragraph', position: node.position, children: [{ type: 'text', value: node.value, position: node.position }],
    };
  }
  if (node.type === 'blockquote') {
    return { ...node, children: node.children.flatMap((child) => {
      const safe = sanitizeBlock(child, policy);
      return safe === null ? [] : [safe];
    }) };
  }
  if (node.type === 'list') return {
    ...node,
    children: node.children.map((item) => ({ ...item, children: item.children.flatMap((child) => {
      const safe = sanitizeBlock(child, policy);
      return safe === null ? [] : [safe];
    }) })),
  };
  if (node.type === 'heading' || node.type === 'paragraph') return {
    ...node,
    children: node.children.flatMap((child) => {
      const safe = sanitizeInline(child, policy);
      return safe === null ? [] : [safe];
    }),
  };
  if (node.type === 'table') return {
    ...node,
    children: node.children.map((row) => ({ ...row, children: row.children.map((cell) => ({
      ...cell,
      children: cell.children.flatMap((child) => {
        const safe = sanitizeInline(child, policy);
        return safe === null ? [] : [safe];
      }),
    })) })),
  };
  return node;
}

/** This AST policy removes raw HTML nodes; it is not an HTML renderer allowlist. */
export function sanitizeAstPolicy(ast: NormalizedMarkdownAst, policy: SanitizeAstPolicy): SafeMarkdownAst {
  return {
    ...ast,
    sourceLines: ast.sourceLines,
    children: ast.children.flatMap((node) => {
      const safe = sanitizeBlock(node, policy);
      return safe === null ? [] : [safe];
    }),
  };
}
