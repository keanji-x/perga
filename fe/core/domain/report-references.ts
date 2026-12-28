// Natural-language references. The Markdown parser and file admission keep their owners.
import { parse, sanitizeAstPolicy, type SafeBlock, type SafeInline } from '../markdown/public.js';
import { parseGitHubReferenceUrl, type GitHubReference } from './issue-url.js';
import { resolveReportSectionPlan, sessionLinkUrl, trackReportLinkUrl, type TrackReport } from './report.js';
import { parseReportFileLink } from './report-file.js';

export type ReferenceRepository = Readonly<Pick<GitHubReference, 'owner' | 'name'>>;
export type ReportTextReference = Readonly<{ text: string; destination: string | null }>;

/** Repository context belongs to all visible prose of one report, including chapter headings and block previews. */
export function reportDocumentReferenceRepository(report: TrackReport | null, readMarkdown: typeof parse = parse): ReferenceRepository | null {
  if (report === null) return null;
  if (report.blocks === null) return reportReferenceRepository([report.body || report.summary], readMarkdown);
  const sectionPlan = resolveReportSectionPlan(report.blocks);
  return reportReferenceRepository(report.blocks.flatMap((block, index) => {
    const heading = sectionPlan[index]?.sectionHeadingMarkdown;
    return [
      ...(heading != null ? [heading] : []),
      ...(block.kind === 'prose' ? [block.payload.markdown] : []),
    ];
  }), readMarkdown);
}

/** Only explicit links in visible prose establish a unique repository. Code/HTML are not context. */
export function reportReferenceRepository(markdown: readonly string[], readMarkdown: typeof parse = parse): ReferenceRepository | null {
  let repository: ReferenceRepository | null = null;
  let ambiguous = false;
  const inlines = (nodes: readonly SafeInline[]) => {
    for (const node of nodes) {
      if (node.type === 'link') {
        const target = parseGitHubReferenceUrl(node.destination);
        if (target !== null) {
          if (repository !== null && (repository.owner !== target.owner || repository.name !== target.name)) ambiguous = true;
          else repository = { owner: target.owner, name: target.name };
        }
      }
      if (node.type === 'link' || node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') inlines(node.children);
    }
  };
  const blocks = (nodes: readonly SafeBlock[]) => {
    for (const node of nodes) {
      switch (node.type) {
        case 'heading': case 'paragraph': inlines(node.children); break;
        case 'blockquote': blocks(node.children); break;
        case 'list': for (const item of node.children) blocks(item.children); break;
        case 'table': for (const row of node.children) for (const cell of row.children) inlines(cell.children); break;
        case 'code': case 'math': case 'thematicBreak': break;
      }
    }
  };
  for (const source of markdown) {
    const parsed = readMarkdown(source);
    if (parsed.status === 'ready') blocks(sanitizeAstPolicy(parsed.value, { rawHtml: 'drop' }).children);
  }
  return ambiguous ? null : repository;
}

/** This recognizes qualified paths, not ordinary identifiers, API routes or command fragments. */
export function qualifiedReportFileReference(value: string): boolean {
  return value.includes('/') && /^(?:(?:\.{1,2}|~)?\/)?[\p{L}\p{M}\p{N}_.-]+(?:\/[\p{L}\p{M}\p{N}_.-]+)*\.[A-Za-z][A-Za-z0-9]*(?::[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*(?::[0-9]+)?|#L[0-9]+(?:-L?[0-9]+)?)?$/u.test(value)
    && parseReportFileLink(value) !== null;
}

const EMBEDDED_BEFORE = /[A-Za-z0-9_@/:.-]/;
const BARE_PERGA_ID_SOURCE = String.raw`(?<![\\#?&=%])\b(?:trk|ses)_[0-9a-f]{32}\b(?![/\\@-]|\.\w)`;
const REPORT_TEXT_REFERENCE_SOURCE = `${String.raw`\b(?:issue|pr|pull request)\s*#[0-9]+\b|(?:(?:\.{1,2}|~)?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]*(?::[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*(?::[0-9]+)?|#L[0-9]+(?:-L?[0-9]+)?)?`}|${BARE_PERGA_ID_SOURCE}`;

export function barePergaIdDestination(value: string): string | null {
  const match = /^(trk|ses)_[0-9a-f]{32}$/.exec(value);
  if (match === null) return null;
  return match[1] === 'trk' ? trackReportLinkUrl(value) : sessionLinkUrl(value);
}

export function qualifiedReportInlineReference(value: string): string | null {
  return barePergaIdDestination(value) ?? (qualifiedReportFileReference(value) ? value : null);
}

function scanTextReferences(
  text: string,
  pattern: RegExp,
  resolve: (spelling: string) => string | null,
): readonly ReportTextReference[] {
  const parts: ReportTextReference[] = [];
  let from = 0;
  for (const match of text.matchAll(pattern)) {
    const before = text[match.index - 1];
    // Keep references embedded in URLs, emails, identifiers and paths intact.
    if (before !== undefined && EMBEDDED_BEFORE.test(before)) continue;
    const spelling = match[0];
    const destination = resolve(spelling);
    if (destination === null) continue;
    if (match.index > from) parts.push({ text: text.slice(from, match.index), destination: null });
    parts.push({ text: spelling, destination });
    from = match.index + spelling.length;
  }
  if (from < text.length || parts.length === 0) parts.push({ text: text.slice(from), destination: null });
  return parts;
}

/** Recognizes only bare Perga-minted Track/Session IDs without activating file paths or issue shorthands. */
export function barePergaIdReferences(text: string): readonly ReportTextReference[] {
  if (!text.includes('trk_') && !text.includes('ses_')) return [{ text, destination: null }];
  return scanTextReferences(text, new RegExp(BARE_PERGA_ID_SOURCE, 'g'), barePergaIdDestination);
}

/** Recognition preserves every character. Admission/navigation happens in the report renderer. */
export function reportTextReferences(text: string, repository: ReferenceRepository | null): readonly ReportTextReference[] {
  return scanTextReferences(text, new RegExp(REPORT_TEXT_REFERENCE_SOURCE, 'gi'), (spelling) => {
    const issue = /^(issue|pr|pull request)\s*#([0-9]+)$/i.exec(spelling);
    if (issue !== null && repository !== null) {
      const collection = issue[1].toLowerCase() === 'issue' ? 'issues' : 'pull';
      return parseGitHubReferenceUrl(`https://github.com/${repository.owner}/${repository.name}/${collection}/${issue[2]}`)?.url ?? null;
    }
    return qualifiedReportInlineReference(spelling);
  });
}
