import { z } from 'zod';
import { compactRefQuote } from './perga-ref.js';

const memoryEntrySchema = z.object({
  ref: z.string(),
  title: z.string(),
  summary: z.string(),
  tags: z.array(z.string()),
  sources: z.array(z.string()),
  body: z.string(),
  updatedAtMs: z.number(),
});

export const builtinMemoryViewSchema = z.object({
  kind: z.enum(['pinned', 'topics']),
  entries: z.array(memoryEntrySchema),
});

export type ReportMemoryEntry = z.infer<typeof memoryEntrySchema>;
export type BuiltinMemoryView = z.infer<typeof builtinMemoryViewSchema>;

export function formatMemoryQuoteHeading(entry: Pick<ReportMemoryEntry, 'title' | 'ref'>): string {
  const title = compactRefQuote(entry.title, 36);
  return title === '' ? entry.ref : `${title} · ${entry.ref}`;
}

export function repeatsSummary({ body, summary }: Pick<ReportMemoryEntry, 'body' | 'summary'>): boolean {
  const opening = body.replace(/<!--[\s\S]*?(?:-->|$)/g, '').trimStart()
    .split(/\r\n?|\n/, 1)[0].replace(/\s+/g, ' ');
  const normalized = summary.trim().replace(/\s+/g, ' ');
  return opening.startsWith(normalized) || opening.replace(/^#{1,6}\s+/, '').startsWith(normalized);
}

export function formatMemoryDate(updatedAtMs: number): string | null {
  const date = new Date(updatedAtMs);
  if (!Number.isFinite(date.valueOf())) return null;
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isTrackSourceId(source: string): boolean {
  return /^trk_[A-Za-z0-9_-]+$/.test(source);
}

export function shortenTrackSourceId(source: string): string {
  return source.length > 18 ? `${source.slice(0, 12)}…${source.slice(-4)}` : source;
}

export function filterMemoryEntries(entries: readonly ReportMemoryEntry[], query: string): readonly ReportMemoryEntry[] {
  const search = query.trim().toLowerCase();
  if (!search) return entries;
  return entries.filter(entry =>
    [entry.title, entry.ref, entry.summary, ...entry.tags].join(' ').toLowerCase().includes(search));
}
