// Mention candidates: ranked Area report references and plugin catalog documentation.
// Report addresses come from the server; plugin reference text is built from catalog metadata.

import { parseReportLink, trackReportLinkUrl } from './report.js';
import { trackDisplayTitle, type TrackTemplate } from './track.js';
import { parseMemoryMentionAddress, type MemoryMention } from './memory.js';

import type { ApiAbortSignal } from '../api/types.js';

export type MentionKind = 'tag' | 'track' | 'block' | 'plugin' | 'template' | 'memory' | 'file';

/** One row of the `@` menu and the chip it becomes. */
export type MentionSuggestion = Readonly<{
  /** Unique across the whole list, so all groups can share one keyed list. */
  id: string;
  kind: MentionKind;
  /** The row's name. */
  label: string;
  /** The row's secondary text, or `null` when the name says everything. */
  detail: string | null;
  /** What the chip shows in the field. */
  chip: string;
  /** The exact text the message carries for this pick, from its candidate producer. */
  insert: string;
  /** A directory pick replaces the editable query and opens its children. */
  continueQuery?: true;
}>;

/** The `@` source's port: the ranked suggestions for the text typed after `@`, type prefix included, abandoned when `signal` aborts. */
export type MentionSearch = (query: string, signal: ApiAbortSignal) => Promise<readonly MentionSuggestion[]>;

/**
 * What the text typed after `@` asks for. A leading `:`, `+`, `#`, `/` or `>` narrows the menu to templates, plugins,
 * tags, tracks or blocks (`kind`) and is not part of the search: `text` is the rest, the server's `q`.
 * The `file:` and `memory:` prefixes also narrow the menu to their matching category.
 * Without a prefix `kind` is `null` and `text` is everything typed, so a name that starts
 * with one of these characters is still found by typing it without that character.
 */
export type MentionQuery = Readonly<{ kind: MentionKind | null; text: string }>;

/** Also accepts a Chinese IME's punctuation: `：`, `＋`, `＃`, `、` and `》`. */
function prefixKind(char: string): MentionKind | null {
  switch (char) {
    case ':': case '：': return 'template';
    case '+': case '＋': return 'plugin';
    case '#': case '＃': return 'tag';
    case '/': case '、': return 'track';
    case '>': case '》': return 'block';
    default: return null;
  }
}

export function mentionQueryOf(typed: string): MentionQuery {
  const file = fileMentionPrefix.exec(typed);
  if (file !== null) return { kind: 'file', text: typed.slice(file[0].length) };
  const memory = /^(?:memory|mem)(?:[:：](.*)|$)/i.exec(typed);
  if (memory !== null) return { kind: 'memory', text: memory[1] ?? '' };
  const kind = prefixKind(typed.charAt(0));
  return kind === null ? { kind, text: typed } : { kind, text: typed.slice(1) };
}

const fileMentionPrefix = /^file[:：]/i;

/** Find a file-only query on this line, or through literal line breaks in a picked path. */
export function fileMentionQueryStart(prefix: string, continued: boolean): number {
  const lineStart = continued ? 0 : Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1;
  const line = prefix.slice(lineStart);
  for (const match of line.matchAll(/(?:^|\s)@/g)) {
    const start = match.index + match[0].length - 1;
    if (fileMentionPrefix.test(line.slice(start + 1))) return lineStart + start;
  }
  return -1;
}

export const TRACK_DRAG_TYPE = 'application/x-perga-track';

type MentionTrack = Readonly<{ id: string; title: string; cwd: string }>;

function trackLabel(track: MentionTrack) {
  return trackDisplayTitle(track.title).replace(/\s+/g, ' ');
}

/** Check for namesakes across the Area before filtering or limiting the menu. */
export function trackMentionSuggestion(track: MentionTrack, area: readonly MentionTrack[], age?: string): MentionSuggestion {
  const label = trackLabel(track);
  const namesakes = area.filter(other => other.id !== track.id && trackLabel(other) === label);
  const duplicate = namesakes.length > 0;
  const prefix = (id: string) => id.replace(/^trk_/, '').slice(0, 8);
  const shortId = namesakes.some(other => prefix(other.id) === prefix(track.id)) ? track.id : prefix(track.id);
  const chip = duplicate ? `${label} · ${shortId}` : label;
  // Keep a title snapshot inside the existing mention syntax, even for titles containing backticks.
  const fence = '`'.repeat(1 + (chip.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0));
  return {
    id: `track:${track.id}`, kind: 'track', label, chip,
    detail: duplicate ? [shortId, age].filter(Boolean).join(' · ') : track.cwd,
    insert: `@${fence}[${chip}](${trackReportLinkUrl(track.id)})${fence}`,
  };
}

/** Only whole canonical links and exact IDs from this Area are eligible for implicit insertion. */
export function transferredTrackMention(text: string, area: readonly MentionTrack[], currentId: string | null): MentionSuggestion | null {
  const value = text.trim();
  const id = parseReportLink(value)?.trackId ?? value;
  if (id === currentId || (value !== id && value !== trackReportLinkUrl(id))) return null;
  const track = area.find(candidate => candidate.id === id);
  return track === undefined ? null : trackMentionSuggestion(track, area);
}

/** A persisted message keeps the server address, not the composer's transient chip metadata. */
export type SentMentionPart = Readonly<{
  text: string; label: string | null; memoryScope?: MemoryMention['scope']; trackId?: string;
}>;

function parseTrackMention(address: string) {
  const match = /^\[(.+)\]\(([^()\s]+)\)$/.exec(address);
  if (match === null) return null;
  const target = parseReportLink(match[2]);
  if (target === null || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target.trackId)
    || trackReportLinkUrl(target.trackId) !== match[2]) return null;
  return { trackId: target.trackId, label: match[1] };
}

function memoryLabel({ scope, key }: Pick<MemoryMention, 'scope' | 'key'>): string {
  const title = scope === 'area' ? 'Area' : 'Global';
  return key === null ? `${title} Memory` : `${title} · ${key}`;
}

export function memoryMentionSuggestion(mention: MemoryMention): MentionSuggestion {
  return {
    id: `memory:${mention.ref}`, kind: 'memory', label: mention.title,
    detail: mention.key === null ? null : [memoryLabel(mention), mention.summary].filter(Boolean).join(' · '),
    chip: memoryLabel(mention), insert: mention.insert,
  };
}

function sentMentionLabel(address: string): string | null {
  if (/^template:[^\s`\p{Cc}]+$/u.test(address)) return address.slice(9);
  if (address.startsWith('tag:')) {
    const tag = address.slice(4);
    // Stored tags obey report_tags::normalize_tag; malformed prefixes must not consume later picks.
    if (tag === '' || /[\s,\p{Cc}]/u.test(tag) || Array.from(tag).length > 64) return null;
    return `#${tag}`;
  }
  // Display the server's path shape only: no identity lookup, canonicality or authorization.
  const canonical = /^\/[^/]+\/([^/]+)\/report\.md(?:#([^\s]+))?$/.exec(address);
  const report = canonical ?? /^area\/reports\/(.+)\.md(?:#([^\s]+))?$/.exec(address);
  if (report === null) return null;
  let name: string;
  try { name = decodeURIComponent(report[1]); } catch { return null; }
  // Block headings are not persisted in the message. Keep its stable ID visible instead.
  return report[2] === undefined ? name : `${name} › ${report[2]}`;
}

/**
 * Recover display pills without fetching today's candidates or changing the sent text.
 * Match complete backtick runs, including the longer fences and edge padding emitted by
 * the server. Unknown addresses and unfinished spans remain literal user text.
 */
function parseMentionParts(text: string, onMention?: (address: string) => void): readonly SentMentionPart[] {
  const parts: SentMentionPart[] = [];
  const openings = /@(`+)/g;
  let end = 0;
  for (let opening = openings.exec(text); opening !== null; opening = openings.exec(text)) {
    const start = openings.lastIndex;
    const fences = /`+/g;
    fences.lastIndex = start;
    let closing = fences.exec(text);
    while (closing !== null && closing[0].length !== opening[1].length) closing = fences.exec(text);
    if (closing === null) continue;
    let address = text.slice(start, closing.index);
    if (address.startsWith(' ') && address.endsWith(' ')) address = address.slice(1, -1);
    const memory = parseMemoryMentionAddress(address);
    const track = parseTrackMention(address);
    const label = track?.label ?? (memory === null ? sentMentionLabel(address) : memoryLabel(memory));
    if (label === null) continue;
    onMention?.(address);
    openings.lastIndex = fences.lastIndex;
    if (opening.index > end) parts.push({ text: text.slice(end, opening.index), label: null });
    end = fences.lastIndex;
    parts.push({ text: text.slice(opening.index, end), label, ...(track === null ? {} : { trackId: track.trackId }), ...(memory === null ? {} : { memoryScope: memory.scope }) });
  }
  if (end < text.length) parts.push({ text: text.slice(end), label: null });
  return parts;
}

/** Recover display chips using the same parser as template extraction. */
export function sentMentionParts(text: string): readonly SentMentionPart[] {
  return parseMentionParts(text);
}

/** Template IDs in message order, preserving repeated mentions. */
export function extractTemplateMentions(text: string): readonly string[] {
  const ids: string[] = [];
  parseMentionParts(text, address => {
    if (address.startsWith('template:')) ids.push(address.slice(9));
  });
  return ids;
}

function hasEmptyInputSchema(schema: unknown): boolean {
  if (schema === undefined) return true;
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false;
  return Object.keys(schema).length === 0;
}

/** Return a template ID for `POST /api/tracks` only when the message names one known ready template without inputs. */
export function selectedReadyTemplateId(
  text: string,
  templates: readonly TrackTemplate[],
): string | undefined {
  const templateIds = extractTemplateMentions(text);
  if (templateIds.length !== 1) return undefined;
  const template = templates.find(candidate => candidate.id === templateIds[0]);
  return template?.availability.status === 'ready' && hasEmptyInputSchema(template.input_schema)
    ? template.id
    : undefined;
}

/** Find templates by title, ID or description without requiring a type prefix. */
export function templateMentionSuggestions(templates: readonly TrackTemplate[], typed: string): readonly MentionSuggestion[] {
  const query = mentionQueryOf(typed);
  if (query.kind !== null && query.kind !== 'template') return [];
  const needle = query.text.trim().toLocaleLowerCase();
  return templates.filter(template => `${template.title} ${template.id} ${template.description ?? ''}`.toLocaleLowerCase().includes(needle))
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id))
    .slice(0, 8).map(template => ({
      id: `template:${template.id}`, kind: 'template', label: template.title,
      chip: template.title, detail: template.description, insert: `@\`template:${template.id}\``,
    }));
}
