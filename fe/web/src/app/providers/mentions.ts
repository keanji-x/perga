import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { memoryMentionsOperation } from '../../../../core/domain/memory.ts';
import {
  memoryMentionSuggestion, mentionQueryOf, templateMentionSuggestions, TRACK_DRAG_TYPE,
  trackMentionSuggestion, transferredTrackMention, type MentionSearch, type MentionSuggestion,
} from '../../../../core/domain/mentions.ts';
import { formatCompactAge } from '../../../../core/domain/relative-time.ts';
import { tracksInAreaOperation, trackTemplatesOperation, type Track, type TrackTemplate } from '../../../../core/domain/track.ts';
import { mentionToken, useMentionTrigger } from '../../features/chat/thread/mention-trigger.tsx';
import { queryKeys } from './query-keys.ts';
import { runOperation } from './query-operation.ts';

/** `trackId` is the track the message is written in, or `null` before there is one. */
export function mentionSearchOf(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, areaId: string | null, trackId: string | null,
  onTemplates?: (templates: readonly TrackTemplate[]) => void,
  memoryAreaId: string | null | false = areaId,
  fileSearch?: MentionSearch,
): MentionSearch {
  return async (typed, signal) => {
    const query = mentionQueryOf(typed);
    if (query.kind === 'file') return fileSearch?.(query.text, signal) ?? [];
    const sources: Promise<readonly MentionSuggestion[]>[] = [];

      if (fileSearch !== undefined && query.kind === null) {
        sources.push(fileSearch(query.text, signal).then(matches => matches.slice(0, 8)));
      }
      if (areaId !== null && (query.kind === null || query.kind === 'track')) {
        const needle = query.text.trim().toLocaleLowerCase();
        sources.push(
          runOperation(transport, { ...tracksInAreaOperation(areaId), signal }, unauthorized)
            .then((tracks) =>
              tracks
                .filter((t) => t.id !== trackId && `${t.title} ${t.id}`.toLocaleLowerCase().includes(needle))
                .slice(0, 8)
                .map(track => trackMentionSuggestion(track, tracks, formatCompactAge(track.updatedAtMs, Date.now())))),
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

export function useAreaMentionTrigger(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, areaId: string | null, trackId: string | null,
  memoryAreaId: string | null | false, fileSearch?: MentionSearch,
) {
  const client = useQueryClient();
  const search = mentionSearchOf(transport, unauthorized, areaId, trackId, undefined, memoryAreaId, fileSearch);
  const trigger = useMentionTrigger(search, memoryAreaId !== false, fileSearch);
  return useMemo(() => {
    if (trigger === undefined || areaId === null) return trigger;
    return {
      ...trigger,
      transfer: {
        type: TRACK_DRAG_TYPE,
        replacesQuery(text: string) {
          const query = mentionQueryOf(text);
          return text === '' || (query.kind === 'track' && query.text === '');
        },
        resolve(text: string) {
          // The shell already loads each Area. Resolve synchronously so a late reply cannot edit another draft.
          const tracks = client.getQueryData<Track[]>(queryKeys.tracksInArea(areaId));
          const match = tracks && transferredTrackMention(text, tracks, trackId);
          return match ? mentionToken(match) : null;
        },
      },
    };
  }, [trigger, areaId, trackId, client]);
}
