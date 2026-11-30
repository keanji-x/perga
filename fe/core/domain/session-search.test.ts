import { expect, it } from 'vitest';
import type { SessionSearchItemDto } from '../api/generated/wire.js';
import { sessionSearchPageDtoSchema } from '../api/perga-v1.js';
import { searchSessionsOperation, sessionSearchMatchPositions } from './session-search.js';

it('encodes scoped search and cursor values and omits a blank query', () => {
  const { method, path } = searchSessionsOperation({ q: '  中文 + a  ', areaId: 'a/1', limit: 5, cursor: 'x.y=' });
  expect(method).toBe('GET');
  expect(path).toBe('/api/v1/sessions/search?q=%E4%B8%AD%E6%96%87%20%2B%20a&areaId=a%2F1&limit=5&cursor=x.y%3D');
  expect(searchSessionsOperation({ q: ' ', trackId: 't' }).path).toBe('/api/v1/sessions/search?trackId=t');
  expect(searchSessionsOperation({}).path).toBe('/api/v1/sessions/search');
});

it('decodes the generated shape and checks route kinds and required nullable fields', () => {
  const item = {
    sessionId: 's', trackId: 't', areaId: 'a', title: null, trackTitle: 'Track', areaName: 'Work',
    isLead: true, provider: 'codex', status: 'idle', archivedAtMs: null, trackClosedAtMs: null,
    updatedAtMs: 10, trackKind: 'track', dailyDate: null, memoryAreaId: null,
  } satisfies SessionSearchItemDto;
  const page = { items: [item], nextCursor: null };
  expect(sessionSearchPageDtoSchema.parse(page)).toEqual(page);
  expect(sessionSearchPageDtoSchema.safeParse({ items: [item] }).success).toBe(false);
  expect(sessionSearchPageDtoSchema.safeParse({ ...page, items: [{ ...item, trackKind: 'today' }] }).success).toBe(false);
  expect(sessionSearchPageDtoSchema.safeParse({ ...page, items: [{ ...item, dailyDate: undefined }] }).success).toBe(false);
});

it('highlights case-insensitive literal, fuzzy, and Unicode matches with original offsets', () => {
  const positions = (text: string, query: string) => [...sessionSearchMatchPositions(text, query)].sort((left, right) => left - right);
  expect(positions('get.Session', '.SESSION')).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  expect(positions('Read the Report', 'rr Read')).toEqual([0, 1, 2, 3, 9]);
  expect(positions('🔍 方案', '🔍 方')).toEqual([0, 1, 2, 3]);
  expect(positions('İPlan', 'plan')).toEqual([1, 2, 3, 4]);
  expect(positions('Report', 'rtz')).toEqual([]);
  expect(positions('Report', ' ')).toEqual([]);
});
