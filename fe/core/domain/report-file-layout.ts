// Pure workspace-relative path formatting and Quick Open query helpers.
// Keeps Report file layout breadcrumbs platform-independent and deterministic.

import { isAbsoluteFilePath, reportFileNavigationPath } from './report-file.js';

export type BreadcrumbSegment = Readonly<{
  name: string;
  /** Directory path up to this segment (workspace-relative, or absolute for out-of-workspace files). */
  path: string;
}>;

export type WorkspacePathParts = Readonly<{
  /** Normalized workspace-relative path when beneath `fileRoot`, otherwise the cleaned path. */
  normalizedPath: string;
  fileName: string;
  /** Parent directory (`''` for workspace root, `'/'` for filesystem root). */
  parentDir: string;
  directorySegments: readonly BreadcrumbSegment[];
}>;

export type CollapsedBreadcrumb = Readonly<{
  leading: readonly BreadcrumbSegment[];
  collapsed: readonly BreadcrumbSegment[];
  trailing: readonly BreadcrumbSegment[];
}>;

export type FileNameTail = Readonly<{
  /** Leading portion of the filename that may ellipsize when constrained. */
  stem: string;
  /** Trailing filename suffix (extension + a short tail) kept intact against narrow overflow. */
  tail: string;
}>;

export type DisambiguatedFileLabel = Readonly<{
  path: string;
  /** Shortest distinguishing directory prefix ending with '/', or '' when the basename is unique or root-level. */
  prefix: string;
  /** Leaf filename (basename). */
  name: string;
}>;

function stripTrailingSlashes(path: string): string {
  if (path === '/' || /^[A-Za-z]:\/$/.test(path)) return path;
  return path.replace(/\/+$/, '');
}

/**
 * Shorten a viewer path to workspace-relative spelling when beneath `fileRoot`, without
 * URL-decoding, stripping line-number suffixes, or collapsing `..` segments on the client
 * (preserving literal `%`, `:1`, and symlink-sensitive paths).
 */
export function normalizeWorkspaceDisplayPath(path: string, fileRoot?: string): string {
  if (path === '') return '';
  const cleaned = stripTrailingSlashes(path);
  const shortened = fileRoot !== undefined && fileRoot !== ''
    ? reportFileNavigationPath(fileRoot, cleaned, '')
    : cleaned;
  const unprefixed = shortened.replace(/^\.\/(?=[^/])/, '');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(unprefixed) || unprefixed === '~' || unprefixed.startsWith('~/')) {
    return shortened;
  }
  return unprefixed;
}

/** Split a file path into ancestor directory segments and leaf filename. */
export function splitWorkspaceRelativePath(path: string, fileRoot?: string): WorkspacePathParts {
  const normalizedPath = normalizeWorkspaceDisplayPath(path, fileRoot);
  if (normalizedPath === '') {
    return { normalizedPath: '', fileName: path, parentDir: '', directorySegments: [] };
  }
  const absolute = normalizedPath.startsWith('/');
  const literalPrefix = normalizedPath.startsWith('./');
  const trimmed = literalPrefix ? normalizedPath.slice(2) : normalizedPath;
  const parts = trimmed.split('/').filter((part) => part !== '');
  const fileName = parts.at(-1) ?? normalizedPath;
  const dirParts = parts.slice(0, -1);
  const directorySegments: BreadcrumbSegment[] = [];
  let acc = '';
  for (const name of dirParts) {
    if (acc === '') {
      acc = absolute ? `/${name}` : literalPrefix ? `./${name}` : name;
    } else {
      acc = `${acc}/${name}`;
    }
    directorySegments.push({ name, path: acc });
  }
  const parentDir = dirParts.length === 0
    ? (absolute ? '/' : '')
    : (directorySegments.at(-1)?.path ?? '');
  return {
    normalizedPath,
    fileName,
    parentDir,
    directorySegments,
  };
}

/**
 * Collapse only intermediate directory segments when a path is deeper than `maxVisibleDirs`.
 * Never invents an ellipsis when nothing is omitted.
 */
export function collapseBreadcrumbSegments(
  segments: readonly BreadcrumbSegment[],
  maxVisibleDirs = 3,
): CollapsedBreadcrumb {
  const limit = Math.max(2, maxVisibleDirs);
  if (segments.length <= limit) {
    return { leading: segments, collapsed: [], trailing: [] };
  }
  const trailingCount = limit - 1;
  return {
    leading: segments.slice(0, 1),
    collapsed: segments.slice(1, segments.length - trailingCount),
    trailing: segments.slice(segments.length - trailingCount),
  };
}

/**
 * Split a filename into a shrinkable leading `stem` and a fixed trailing `tail` so narrow
 * viewports middle-ellipsize long filenames while preserving the extension (e.g. `.md`).
 * Concatenating `stem + tail` always equals `fileName`.
 */
export function splitFileNameTail(fileName: string): FileNameTail {
  const fileChars = Array.from(fileName);
  const dot = fileName.lastIndexOf('.');
  const extension = dot > 0 && dot < fileName.length - 1 ? fileName.slice(dot) : '';
  const extChars = Array.from(extension);
  if (extChars.length > 0 && extChars.length <= 10 && fileChars.length > extChars.length) {
    const extraTail = fileChars.length > extChars.length + 4 ? 3 : 0;
    const tailLen = Math.min(
      extChars.length + extraTail,
      Math.max(extChars.length, Math.floor(fileChars.length / 2)),
    );
    const safeTail = Math.min(tailLen, fileChars.length - 1);
    return {
      stem: fileChars.slice(0, fileChars.length - safeTail).join(''),
      tail: fileChars.slice(fileChars.length - safeTail).join(''),
    };
  }
  return { stem: fileName, tail: '' };
}

/**
 * Format a directory path as a Quick Open directory-mode query (`''` at workspace root).
 * Ordinary workspace-relative directories receive a `./` prefix so Quick Open enters
 * literal directory listing mode rather than fzf search (avoiding `!`, `'`, `^`, `$`,
 * space syntax and fuzzy matches outside the folder).
 */
export function quickOpenQueryForDirectory(directory: string): string {
  const cleaned = stripTrailingSlashes(directory);
  if (cleaned === '') return '';
  const trailing = cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
  if (isAbsoluteFilePath(trailing) || /^(?:~|\.\.?)\//.test(trailing)) {
    return trailing;
  }
  return `./${trailing}`;
}

type ParsedDisambiguationPath = Readonly<{
  path: string;
  dirs: readonly string[];
  name: string;
  rawPrefix: string;
}>;

function escapeSingleLineDisplay(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function splitPathForDisambiguation(path: string): ParsedDisambiguationPath {
  if (path === '' || path === '/') return { path, dirs: [], name: path, rawPrefix: '' };
  const lastSlash = path.lastIndexOf('/');
  if (lastSlash < 0) return { path, dirs: [], name: escapeSingleLineDisplay(path), rawPrefix: '' };
  const name = escapeSingleLineDisplay(path.slice(lastSlash + 1));
  const rawPrefix = escapeSingleLineDisplay(path.slice(0, lastSlash + 1));
  const dirPart = path.slice(0, lastSlash);
  const segments = dirPart
    .split('/')
    .filter((segment) => segment !== '')
    .map(escapeSingleLineDisplay);
  const dirs = path.startsWith('/') ? ['/', ...segments] : segments;
  return { path, dirs, name, rawPrefix };
}

function formatDirectoryPrefix(dirs: readonly string[], depth: number): string {
  if (depth <= 0 || dirs.length === 0) return '';
  const slice = dirs.slice(-depth);
  if (slice[0] === '/') {
    return slice.length === 1 ? '/' : `/${slice.slice(1).join('/')}/`;
  }
  return `${slice.join('/')}/`;
}

const COMPACT_PREFIX_THRESHOLD = 10;
const MIDDLE_COMPACT_TARGET = 11;
const MIN_ELIDED_PREFIX_CHARS = 3;
const BOUNDARY_SEARCH_WINDOW = 8;
const FALLBACK_CONTEXT_CHARS = 2;

type MiddleCut = Readonly<{ headEnd: number; tailStart: number }>;

function isPrefixSeparator(char: string, includeSpace: boolean): boolean {
  return char === '/' || char === '-' || char === '_' || char === '.' || (includeSpace && char === ' ');
}

function commonLeadingLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

function commonTrailingLength(left: readonly string[], right: readonly string[]): number {
  const limit = Math.min(left.length, right.length);
  let count = 0;
  while (count < limit && left[left.length - 1 - count] === right[right.length - 1 - count]) count += 1;
  return count;
}

function chooseLeadingCut(body: readonly string[], commonLead: number): number {
  if (commonLead < MIN_ELIDED_PREFIX_CHARS) return 0;
  const nearSpaceDiff = body[commonLead] === ' ' || body[commonLead - 1] === ' ';
  const windowStart = Math.max(0, commonLead - BOUNDARY_SEARCH_WINDOW);
  let cut = -1;
  for (let index = commonLead - 1; index >= windowStart; index -= 1) {
    if (isPrefixSeparator(body[index], !nearSpaceDiff)) {
      cut = index + 1;
      break;
    }
  }
  if (cut < 0) {
    cut = Math.max(0, commonLead - FALLBACK_CONTEXT_CHARS);
  }
  if (cut >= body.length) {
    cut = Math.max(0, body.length - FALLBACK_CONTEXT_CHARS);
  }
  const ellipsisLen = cut > 0 && body[cut - 1] === '/' ? 2 : 1;
  return cut - ellipsisLen >= MIN_ELIDED_PREFIX_CHARS ? cut : 0;
}

function chooseTrailingCut(body: readonly string[], leadCut: number, commonTrail: number): number {
  if (commonTrail < MIN_ELIDED_PREFIX_CHARS) return 0;
  const diffEnd = body.length - commonTrail;
  if (diffEnd <= leadCut) return 0;
  const nearSpaceDiff = body[diffEnd] === ' ' || body[diffEnd - 1] === ' ';
  const windowEnd = Math.min(body.length - 1, diffEnd + BOUNDARY_SEARCH_WINDOW);
  let keepEnd = -1;
  for (let index = diffEnd; index <= windowEnd; index += 1) {
    if (isPrefixSeparator(body[index], !nearSpaceDiff)) {
      keepEnd = index;
      break;
    }
  }
  if (keepEnd < 0) {
    keepEnd = Math.min(body.length, diffEnd + FALLBACK_CONTEXT_CHARS);
  }
  const trailCut = body.length - keepEnd;
  const ellipsisLen = keepEnd < body.length && body[keepEnd] === '/' ? 2 : 1;
  return keepEnd > leadCut && trailCut - ellipsisLen >= MIN_ELIDED_PREFIX_CHARS ? trailCut : 0;
}

function formatCompactedPrefix(
  body: readonly string[],
  leadCut: number,
  trailCut: number,
  middleCut: MiddleCut | null = null,
): string {
  const keepEnd = body.length - trailCut;
  const kept = body.slice(leadCut, keepEnd);
  const leadEllipsis = leadCut > 0 ? (body[leadCut - 1] === '/' ? '…/' : '…') : '';
  const trailEllipsis = trailCut > 0 ? (body[keepEnd] === '/' ? '/…' : '…') : '';
  if (middleCut === null) {
    return `${leadEllipsis}${kept.join('')}${trailEllipsis}/`;
  }
  const head = kept.slice(0, middleCut.headEnd).join('');
  const tail = kept.slice(middleCut.tailStart).join('');
  const midEllipsis = kept[middleCut.headEnd] === '/' && kept[middleCut.tailStart - 1] === '/'
    ? '/…/'
    : kept[middleCut.headEnd] === '/'
      ? '/…'
      : kept[middleCut.tailStart - 1] === '/'
        ? '…/'
        : '…';
  return `${leadEllipsis}${head}${midEllipsis}${tail}${trailEllipsis}/`;
}

function chooseMiddleCut(
  kept: readonly string[],
  otherKepts: readonly (readonly string[])[],
  extraChars: number,
): MiddleCut | null {
  let maxLead = 0;
  for (const other of otherKepts) {
    if (other.length === 0) continue;
    const lead = commonLeadingLength(kept, other);
    if (lead > maxLead) maxLead = lead;
  }
  const tailStart = chooseLeadingCut(kept, maxLead);
  if (tailStart <= MIN_ELIDED_PREFIX_CHARS) return null;

  let headDiffEnd = 0;
  for (const other of otherKepts) {
    if (other.length === 0) continue;
    const lead = commonLeadingLength(kept, other);
    if (lead < tailStart) {
      headDiffEnd = Math.max(headDiffEnd, lead + 1);
    }
  }
  if (headDiffEnd === 0) return null;

  const tailLen = kept.length - tailStart;
  const maxHead = tailStart - MIN_ELIDED_PREFIX_CHARS;
  if (headDiffEnd > maxHead) return null;

  const minHead = Math.min(maxHead, Math.max(headDiffEnd + FALLBACK_CONTEXT_CHARS, 3));
  const budget = Math.min(
    maxHead,
    Math.max(minHead, MIDDLE_COMPACT_TARGET - extraChars - 1 - tailLen),
  );
  const nearSpaceDiff = kept[headDiffEnd] === ' ' || kept[headDiffEnd - 1] === ' ';
  let headEnd = -1;
  for (let index = headDiffEnd; index <= budget; index += 1) {
    if (isPrefixSeparator(kept[index], !nearSpaceDiff)) {
      headEnd = index;
      break;
    }
  }
  if (headEnd < 0) headEnd = minHead;
  if (headEnd <= 0 || tailStart - headEnd < MIN_ELIDED_PREFIX_CHARS) return null;
  return { headEnd, tailStart };
}

/**
 * Compact long prefixes inside a colliding basename group by eliding shared leading,
 * trailing, and interior substrings so distinguishing tokens stay visible in narrow
 * panels, while preserving uniqueness across the group.
 */
function compactCollidingPrefixes(
  group: readonly ParsedDisambiguationPath[],
  prefixByPath: Map<string, string>,
): void {
  const entries = group.map((item) => {
    const full = prefixByPath.get(item.path) ?? '';
    const chars = Array.from(full);
    const hasTrailingSlash = chars.at(-1) === '/';
    const body = hasTrailingSlash ? chars.slice(0, -1) : chars;
    return {
      path: item.path,
      full,
      hasTrailingSlash,
      body,
      leadCut: 0,
      trailCut: 0,
      middleCut: null as MiddleCut | null,
    };
  });

  for (const entry of entries) {
    if (!entry.hasTrailingSlash || entry.body.length + 1 <= COMPACT_PREFIX_THRESHOLD) continue;
    let maxLead = 0;
    for (const sibling of entries) {
      if (sibling === entry || !sibling.hasTrailingSlash || sibling.body.length === 0) continue;
      const lead = commonLeadingLength(entry.body, sibling.body);
      if (lead > maxLead) maxLead = lead;
    }
    entry.leadCut = chooseLeadingCut(entry.body, maxLead);

    if (entry.body.length - entry.leadCut + 1 > COMPACT_PREFIX_THRESHOLD) {
      let maxTrail = 0;
      for (const sibling of entries) {
        if (sibling === entry || !sibling.hasTrailingSlash || sibling.body.length === 0) continue;
        const trail = commonTrailingLength(entry.body, sibling.body);
        if (trail > maxTrail) maxTrail = trail;
      }
      entry.trailCut = chooseTrailingCut(entry.body, entry.leadCut, maxTrail);
    }
  }

  for (;;) {
    const buckets = new Map<string, typeof entries>();
    for (const entry of entries) {
      const candidate = entry.leadCut === 0 && entry.trailCut === 0
        ? entry.full
        : formatCompactedPrefix(entry.body, entry.leadCut, entry.trailCut);
      const bucket = buckets.get(candidate);
      if (bucket === undefined) buckets.set(candidate, [entry]);
      else bucket.push(entry);
    }
    let adjusted = false;
    for (const bucket of buckets.values()) {
      if (bucket.length <= 1) continue;
      for (const entry of bucket) {
        if (entry.leadCut === 0 && entry.trailCut === 0) continue;
        let minLead = entry.body.length;
        let minTrail = entry.body.length;
        for (const other of bucket) {
          if (other === entry) continue;
          minLead = Math.min(minLead, commonLeadingLength(entry.body, other.body));
          minTrail = Math.min(minTrail, commonTrailingLength(entry.body, other.body));
        }
        const nextLead = entry.leadCut > 0 ? Math.min(entry.leadCut, chooseLeadingCut(entry.body, minLead)) : 0;
        const nextTrail = entry.trailCut > 0 ? Math.min(entry.trailCut, chooseTrailingCut(entry.body, nextLead, minTrail)) : 0;
        if (nextLead < entry.leadCut || nextTrail < entry.trailCut) {
          entry.leadCut = nextLead;
          entry.trailCut = nextTrail;
        } else {
          entry.leadCut = 0;
          entry.trailCut = 0;
        }
        adjusted = true;
      }
    }
    if (!adjusted) break;
  }

  const keptByEntry = entries.map((entry) =>
    entry.hasTrailingSlash ? entry.body.slice(entry.leadCut, entry.body.length - entry.trailCut) : [],
  );
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const kept = keptByEntry[index];
    if (!entry.hasTrailingSlash || kept.length + 1 <= COMPACT_PREFIX_THRESHOLD) continue;
    const otherKepts = keptByEntry.filter((_, otherIndex) => otherIndex !== index);
    const extraChars = (entry.leadCut > 0 ? 1 : 0) + (entry.trailCut > 0 ? 1 : 0) + 1;
    entry.middleCut = chooseMiddleCut(kept, otherKepts, extraChars);
  }

  for (;;) {
    const buckets = new Map<string, typeof entries>();
    for (const entry of entries) {
      const candidate = entry.leadCut === 0 && entry.trailCut === 0 && entry.middleCut === null
        ? entry.full
        : formatCompactedPrefix(entry.body, entry.leadCut, entry.trailCut, entry.middleCut);
      const bucket = buckets.get(candidate);
      if (bucket === undefined) buckets.set(candidate, [entry]);
      else bucket.push(entry);
    }
    let cleared = false;
    for (const bucket of buckets.values()) {
      if (bucket.length <= 1) continue;
      for (const entry of bucket) {
        if (entry.middleCut !== null) {
          entry.middleCut = null;
          cleared = true;
        }
      }
    }
    if (!cleared) break;
  }

  for (const entry of entries) {
    if (entry.leadCut > 0 || entry.trailCut > 0 || entry.middleCut !== null) {
      prefixByPath.set(
        entry.path,
        formatCompactedPrefix(entry.body, entry.leadCut, entry.trailCut, entry.middleCut),
      );
    }
  }
}

/**
 * Derive display labels for a list of file paths, keeping unique basenames bare and
 * prepending the shortest distinguishing trailing directory prefix only when multiple
 * distinct paths share a basename.
 */
export function disambiguateFilePaths(paths: readonly string[]): readonly DisambiguatedFileLabel[] {
  if (paths.length === 0) return [];
  const parsedByPath = new Map<string, ParsedDisambiguationPath>();
  const byName = new Map<string, ParsedDisambiguationPath[]>();
  for (const path of paths) {
    if (parsedByPath.has(path)) continue;
    const parsed = splitPathForDisambiguation(path);
    parsedByPath.set(path, parsed);
    const group = byName.get(parsed.name);
    if (group === undefined) byName.set(parsed.name, [parsed]);
    else group.push(parsed);
  }

  const prefixByPath = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length === 1) {
      prefixByPath.set(group[0].path, '');
      continue;
    }
    const depths = new Map<string, number>(group.map((item) => [item.path, 1]));
    let buckets = new Map<string, ParsedDisambiguationPath[]>();
    for (;;) {
      buckets = new Map<string, ParsedDisambiguationPath[]>();
      for (const item of group) {
        const candidate = formatDirectoryPrefix(item.dirs, depths.get(item.path) ?? 1);
        const bucket = buckets.get(candidate);
        if (bucket === undefined) buckets.set(candidate, [item]);
        else bucket.push(item);
      }
      let progressed = false;
      for (const bucket of buckets.values()) {
        if (bucket.length <= 1) continue;
        for (const item of bucket) {
          const current = depths.get(item.path) ?? 1;
          if (current < item.dirs.length) {
            depths.set(item.path, current + 1);
            progressed = true;
          }
        }
      }
      if (!progressed) break;
    }
    for (const [prefix, bucket] of buckets) {
      if (bucket.length === 1) {
        prefixByPath.set(bucket[0].path, prefix);
      } else {
        for (const item of bucket) {
          prefixByPath.set(item.path, item.rawPrefix);
        }
      }
    }
    compactCollidingPrefixes(group, prefixByPath);
  }

  return paths.map((path) => {
    const parsed = parsedByPath.get(path) ?? splitPathForDisambiguation(path);
    return {
      path,
      prefix: prefixByPath.get(path) ?? '',
      name: parsed.name,
    };
  });
}
