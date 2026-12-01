import { sessionSearchPageDtoSchema } from '../api/perga-v1.js';
import type { SessionSearchPageDto } from '../api/generated/wire.js';
import type { ApiAbortSignal, ApiOperation } from '../api/types.js';

export type SessionSearchFilter = Readonly<{
  q?: string;
  limit?: number;
  cursor?: string;
} & ({ areaId: string; trackId?: never } | { trackId: string; areaId?: never } | { areaId?: never; trackId?: never })>;

export function searchSessionsOperation(filter: SessionSearchFilter, signal?: ApiAbortSignal): ApiOperation<SessionSearchPageDto> {
  const search = Object.entries({
    q: filter.q?.trim() || undefined, areaId: filter.areaId, trackId: filter.trackId, limit: filter.limit, cursor: filter.cursor,
  })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`).join('&');
  return {
    method: 'GET',
    path: `/api/v1/sessions/search${search === '' ? '' : `?${search}`}`,
    signal,
    responseSchema: sessionSearchPageDtoSchema,
  };
}

/** UTF-16 offsets into the displayed text. Partial subsequences are discarded. */
export function sessionSearchMatchPositions(text: string, query: string): ReadonlySet<number> {
  const positions = new Set<number>();
  const term = query.trim();
  if (term === '' || text === '') return positions;
  // Match against the original spelling so Unicode case folding cannot shift offsets.
  const literal = (value: string) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const mark = (index: number, length: number) => {
    for (let i = 0; i < length; i += 1) positions.add(index + i);
  };
  const markLiteral = (value: string) => {
    const matches = [...text.matchAll(literal(value))];
    for (const match of matches) mark(match.index, match[0].length);
    return matches.length > 0;
  };
  if (markLiteral(term)) return positions;

  for (const token of term.split(/\s+/u)) {
    if (markLiteral(token)) continue;
    const characters = [...token];
    const matched: { index: number; length: number }[] = [];
    let index = 0;
    for (const character of text) {
      if (character.toUpperCase() === characters[matched.length].toUpperCase()) {
        matched.push({ index, length: character.length });
        if (matched.length === characters.length) {
          for (const hit of matched) mark(hit.index, hit.length);
          break;
        }
      }
      index += character.length;
    }
  }
  return positions;
}
