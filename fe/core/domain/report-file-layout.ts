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

type SplitPathSegments = Readonly<{
  absolute: boolean;
  literalDotPrefix: boolean;
  fileName: string;
  dirParts: readonly string[];
}>;

function splitPathSegments(path: string): SplitPathSegments {
  const absolute = path.startsWith('/');
  const literalDotPrefix = path.startsWith('./');
  const trimmed = literalDotPrefix ? path.slice(2) : path;
  const parts = trimmed.split('/').filter((part) => part !== '');
  return {
    absolute,
    literalDotPrefix,
    fileName: parts.at(-1) ?? path,
    dirParts: parts.slice(0, -1),
  };
}

/** Split a file path into ancestor directory segments and leaf filename. */
export function splitWorkspaceRelativePath(path: string, fileRoot?: string): WorkspacePathParts {
  const normalizedPath = normalizeWorkspaceDisplayPath(path, fileRoot);
  if (normalizedPath === '') {
    return { normalizedPath: '', fileName: path, parentDir: '', directorySegments: [] };
  }
  const { absolute, literalDotPrefix, fileName, dirParts } = splitPathSegments(normalizedPath);
  const directorySegments: BreadcrumbSegment[] = [];
  let acc = '';
  for (const name of dirParts) {
    if (acc === '') {
      acc = absolute ? `/${name}` : literalDotPrefix ? `./${name}` : name;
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

function parseDisambiguationPath(path: string): ParsedDisambiguationPath {
  if (path === '' || path === '/') return { path, dirs: [], name: path, rawPrefix: '' };
  const lastSlash = path.lastIndexOf('/');
  if (lastSlash < 0) return { path, dirs: [], name: path, rawPrefix: '' };
  const { absolute, literalDotPrefix, fileName, dirParts } = splitPathSegments(path);
  const dirs = absolute ? ['/', ...dirParts] : literalDotPrefix ? ['.', ...dirParts] : dirParts;
  return { path, dirs, name: fileName, rawPrefix: path.slice(0, lastSlash + 1) };
}

function formatDirectoryPrefix(dirs: readonly string[], depth: number): string {
  if (depth <= 0 || dirs.length === 0) return '';
  const slice = dirs.slice(-depth);
  return slice[0] === '/'
    ? (slice.length === 1 ? '/' : `/${slice.slice(1).join('/')}/`)
    : `${slice.join('/')}/`;
}

/**
 * Trim a long shared leading run across a colliding group's prefixes (e.g.
 * `20261229-181401/` vs `20261229-181402/` -> `…181401/` vs `…181402/`) so
 * distinguishing suffixes stay visible in narrow rows.
 */
function trimSharedLeadingPrefix(prefixes: readonly string[]): readonly string[] {
  const bodies = prefixes.map((prefix) => (prefix.endsWith('/') ? Array.from(prefix.slice(0, -1)) : []));
  if (bodies.some((body) => body.length === 0)) return prefixes;
  let shared = bodies[0].length;
  for (let i = 1; i < bodies.length; i += 1) {
    let k = 0;
    const limit = Math.min(shared, bodies[i].length);
    while (k < limit && bodies[0][k] === bodies[i][k]) k += 1;
    shared = k;
  }
  if (shared < 6 || bodies.every((body) => body.length + 1 <= 10)) return prefixes;
  const separator = Math.max(
    bodies[0].lastIndexOf('/', shared - 1),
    bodies[0].lastIndexOf('-', shared - 1),
    bodies[0].lastIndexOf('_', shared - 1),
    bodies[0].lastIndexOf('.', shared - 1),
  );
  const cut = separator >= 3 && shared - separator <= 8 ? separator + 1 : shared - 2;
  if (cut < 4) return prefixes;
  const ellipsis = bodies[0][cut - 1] === '/' ? '…/' : '…';
  const trimmed = bodies.map((body) => (cut < body.length ? `${ellipsis}${body.slice(cut).join('')}/` : null));
  if (trimmed.some((value) => value === null) || new Set(trimmed).size !== prefixes.length) return prefixes;
  return trimmed.map((value) => value ?? '');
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
    const parsed = parseDisambiguationPath(path);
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
        for (const item of bucket) prefixByPath.set(item.path, item.rawPrefix);
      }
    }
    const resolved = group.map((item) => prefixByPath.get(item.path) ?? '');
    const compacted = trimSharedLeadingPrefix(resolved);
    for (let i = 0; i < group.length; i += 1) {
      prefixByPath.set(group[i].path, compacted[i]);
    }
  }

  return paths.map((path) => {
    const parsed = parsedByPath.get(path) ?? parseDisambiguationPath(path);
    return { path, prefix: prefixByPath.get(path) ?? '', name: parsed.name };
  });
}
