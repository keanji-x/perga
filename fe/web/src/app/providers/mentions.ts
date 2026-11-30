import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { memoryMentionsOperation } from '../../../../core/domain/memory.ts';
import { memoryMentionSuggestion,mentionQueryOf,templateMentionSuggestions,type MentionSearch,type MentionSuggestion } from '../../../../core/domain/mentions.ts';
import { createQuickOpenFileIndex, quickOpenFileEntries, type QuickOpenEntry } from '../../../../core/domain/quick-open.ts';
import { tracksInAreaOperation,trackTemplatesOperation,type TrackTemplate } from '../../../../core/domain/track.ts';
import { runOperation } from './query-operation.ts';
import { trackFileIndexQueryOptions, trackFileSupplementQueryOptions, waitForFileSearchPause } from './track-file-search.ts';

function fileMention({ path, name, directory }: QuickOpenEntry): MentionSuggestion {
  const fence = '`'.repeat(1 + Math.max(0, ...Array.from(path.matchAll(/`+/g), run => run[0].length)));
  const pad = path.startsWith('`') || path.endsWith('`')
    || (path.startsWith(' ') && path.endsWith(' ') && path.trim() !== '') ? ' ' : '';
  return { id: `file:${path}`, kind: 'file', label: name, detail: directory || null, chip: name,
    insert: `${fence}${pad}${path}${pad}${fence}` };
}

function trackFileMentionSearch(
  client: QueryClient, transport: ApiTransportPort, unauthorized: UnauthorizedChannel, trackId: string,
): MentionSearch {
  const recent = createQuickOpenFileIndex([]);
  return async (query, signal) => {
    // The shared fetch can also be serving Ctrl+P. Cancel this search's answer without cancelling that fetch.
    const index = await client.fetchQuery(trackFileIndexQueryOptions(transport, unauthorized, trackId));
    if (signal.aborted) return [];
    let supplement;
    if (index.truncated && query !== '') {
      // Only start a shared scan once this composer has stopped changing its query.
      await waitForFileSearchPause(signal);
      if (signal.aborted) return [];
      supplement = await client.fetchQuery(trackFileSupplementQueryOptions(transport, unauthorized, trackId, query, false))
        .catch(() => undefined);
    }
    return signal.aborted ? [] : quickOpenFileEntries(query, recent, index.files, supplement).slice(0, 8).map(fileMention);
  };
}

/** `trackId` is the track the message is written in, or `null` before there is one. */
export function mentionSearchOf(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, areaId: string | null, trackId: string | null,
  onTemplates?: (templates: readonly TrackTemplate[]) => void,
  memoryAreaId: string | null | false = areaId,
  fileSearch?: MentionSearch,
): MentionSearch {
  return async (typed, signal) => {
    const query = mentionQueryOf(typed);
    const sources: Promise<readonly MentionSuggestion[]>[] = [];

      if (fileSearch !== undefined && (query.kind === null || query.kind === 'file')) {
        sources.push(fileSearch(query.text.trim(), signal));
      }
      if (areaId !== null && (query.kind === null || query.kind === 'track')) {
        const needle = query.text.trim().toLocaleLowerCase();
        sources.push(
          runOperation(transport, { ...tracksInAreaOperation(areaId), signal }, unauthorized)
            .then((tracks) =>
              tracks
                .filter((t) => t.id !== trackId && `${t.title} ${t.id}`.toLocaleLowerCase().includes(needle))
                .slice(0, 8)
                .map((t): MentionSuggestion => {
                  const label = t.title.trim() !== '' ? t.title : t.id;
                  return {
                    id: `track:${t.id}`,
                    kind: 'track',
                    label,
                    detail: t.cwd ?? null,
                    chip: label,
                    insert: `@\`/~${encodeURIComponent(areaId)}/${encodeURIComponent(label)}/report.md\``,
                  };
                })),
        );
      }
      if (query.kind === null || query.kind === 'template') {
        sources.push(
          runOperation(transport, { ...trackTemplatesOperation(), signal }, unauthorized)
            .then((templates) => {
              if (!signal.aborted) onTemplates?.(templates);
              return templateMentionSuggestions(templates, typed);
            }),
        );
      }
      if (memoryAreaId !== false && (typed === '' || query.kind === 'memory')) {
        sources.push(runOperation(transport, { ...memoryMentionsOperation(memoryAreaId, query.text), signal }, unauthorized)
          .then(mentions => mentions.map(memoryMentionSuggestion)));
      }
      if (sources.length === 0) return [];
      const results = await Promise.allSettled(sources);
      return results.flatMap((result) => result.status === 'fulfilled' ? [...result.value] : []);

  };
}

export function useMentionSearch(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, areaId: string | null, trackId: string | null,
  onTemplates?: (templates: readonly TrackTemplate[]) => void,
  memoryAreaId: string | null | false = areaId,
  fileTrackId: string | null = null,
): MentionSearch {
  const client = useQueryClient();
  return useMemo(
    () => mentionSearchOf(transport, unauthorized, areaId, trackId, onTemplates, memoryAreaId,
      fileTrackId === null ? undefined : trackFileMentionSearch(client, transport, unauthorized, fileTrackId)),
    [transport, unauthorized, areaId, trackId, onTemplates, memoryAreaId, client, fileTrackId],
  );
}
