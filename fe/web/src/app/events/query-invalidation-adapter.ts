// Turns reducer effects into TanStack cache operations using the shared resource addresses.

import type { PergaStreamDelta } from "../../../../core/api/perga-v1.ts";
import { newestArea,toArea } from '../../../../core/domain/area.ts';
import type { EventEffect } from '../../../../core/events/reducer.ts';
import { retireAreaQueries,type AreaQueryLifecyclePort } from '../providers/area-query-lifecycle.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { cancelThenInvalidate } from './query-refresh.ts';

export type SessionLiveToolState = Readonly<{
  segment?: number;
  callId: string;
  name: string | null;
  args: unknown;
  phase: string;
  isError: boolean;
}>;

export type SessionLiveBuffer = Readonly<{
  parts?: readonly Readonly<{ sequence: number; delta: string; segment?: number }>[];
  textSegments?: readonly Readonly<{ sequence: number; length: number }>[];
  thoughts?: readonly { segment?: number; text: string }[];
  sessionId: string;
  turnId: string;
  text: string;
  tools: readonly SessionLiveToolState[];
  updatedAtMs: number;
  completed?: boolean;
}>;

export function applySessionDeltaToBuffer(
  previous: SessionLiveBuffer | undefined,
  delta: PergaStreamDelta,
): SessionLiveBuffer {
  const base: SessionLiveBuffer = previous !== undefined && previous.turnId === delta.turnId
    ? previous
    : {
      sessionId: delta.sessionId,
      turnId: delta.turnId,
      text: '',
      tools: [],
      updatedAtMs: delta.createdAtMs,
    };
  if (delta.kind === 'session.text_delta') {
    if (delta.sequence !== undefined && delta.sequence <= (base.parts?.at(-1)?.sequence ?? 0)) return base;
    const parts = delta.sequence === undefined ? base.parts
      : [...(base.parts ?? []), { sequence: delta.sequence, segment: delta.segment, delta: delta.delta }].slice(-128);
    const textSegments = delta.segment === undefined ? undefined : [...(base.textSegments ?? [])];
    if (textSegments && delta.segment !== undefined) {
      const last = textSegments.at(-1);
      if (last?.sequence === delta.segment) textSegments[textSegments.length - 1] = { ...last, length: last.length + delta.delta.length };
      else textSegments.push({ sequence: delta.segment, length: delta.delta.length });
    }
    return { ...base, text: base.text + delta.delta, textSegments, parts, updatedAtMs: delta.createdAtMs };
  }
  if (delta.kind === 'session.thinking_delta') {
    const thoughts = [...(base.thoughts ?? [])];
    const last = thoughts.at(-1);
    if (last && last.segment === delta.segment) thoughts[thoughts.length - 1] = { ...last, text: last.text + delta.delta };
    else thoughts.push({ segment: delta.segment, text: delta.delta });
    return { ...base, thoughts, updatedAtMs: delta.createdAtMs };
  }
  const existing = base.tools.findIndex((tool) => tool.callId === delta.callId);
  const nextTool: SessionLiveToolState = {
    segment: delta.segment ?? base.tools[existing]?.segment,
    callId: delta.callId,
    name: delta.name ?? (existing >= 0 ? base.tools[existing].name : null),
    args: delta.args ?? (existing >= 0 ? base.tools[existing].args : null),
    phase: delta.phase,
    isError: delta.isError,
  };
  const tools = existing >= 0
    ? base.tools.map((tool, index) => (index === existing ? nextTool : tool))
    : [...base.tools, nextTool];
  return { ...base, tools, updatedAtMs: delta.createdAtMs };
}

/** The slice of `QueryClient` the adapter is allowed to use. */
export interface QueryCachePort extends AreaQueryLifecyclePort {
  invalidateQueries(filters?: { queryKey?: readonly unknown[] }): unknown;
  resetQueries(filters: { queryKey: readonly unknown[] }): unknown;
  removeQueries(filters: { queryKey: readonly unknown[] }): unknown;
  getQueryData<T>(queryKey: readonly unknown[]): T | undefined;
  clear(): void;
}

/**
 * TanStack reuses an in-flight initial fetch even after `invalidateQueries`, and the stale response
 * then clears `isInvalidated`. Event-driven reads need a replacement
 * read started after the event, even when the transport ignores abort.
 */
function invalidateQuery(client: QueryCachePort, queryKey: readonly unknown[]): void {
  const cancelFirst = [
    queryKeys.trackDetailPrefix(), queryKeys.trackViewsPrefix(),
    queryKeys.transcriptPrefix(), queryKeys.plannerRun(''), queryKeys.trackBacklinksPrefix(),
    queryKeys.trackTemplates(), queryKeys.trackTerminals(''),
  ].some(prefix => prefix[0] === queryKey[0])
    || (queryKey[0] === queryKeys.overlaysByKind('track')[0] && queryKey[1] === queryKeys.overlaysByKind('track')[1]);
  if (!cancelFirst) {
    void client.invalidateQueries({ queryKey });
    return;
  }
  void cancelThenInvalidate(client, queryKey);
}

/**
 * Applies the effects of one reduction; stream lifecycle effects are the bridge's. Write-through
 * updates only an existing cached area; a missing row stays absent until the invalidation refetches.
 */
export function applyEventEffects(client: QueryCachePort, effects: readonly EventEffect[]): void {
  for (const effect of effects) {
    if (effect.type === 'clear-cache') {
      client.clear();
      continue;
    }
    if (effect.type === 'invalidate') {
      // A null key set is the reducer's "everything is suspect" signal after a replay.
      if (effect.keys === null) {
        // A replay boundary cannot certify retained windows behind the latest page.
        void client.resetQueries({ queryKey: queryKeys.transcriptPrefix() });
        void cancelThenInvalidate(client, queryKeys.overlaysByKind('track'), null);
        continue;
      }
      for (const key of effect.keys) {
        invalidateQuery(client, key);
      }
      continue;
    }
    if (effect.type === 'write-through') {
      for (const write of effect.writes) {
        if (write.mode === 'area-deleted') {
          retireAreaQueries(client, write.areaId);
          continue;
        }
        if (write.mode === 'reset-query') {
          void client.resetQueries({ queryKey: write.key });
          continue;
        }
        if (write.mode === 'session-delta') {
          const previous = client.getQueryData<SessionLiveBuffer>(write.key);
          client.setQueryData(write.key, applySessionDeltaToBuffer(previous, write.delta));
          continue;
        }
        if (write.mode === 'session-turn-completed') {
          const previous = client.getQueryData<SessionLiveBuffer>(write.key);
          if (previous !== undefined && previous.turnId === write.turnId) {
            client.setQueryData(write.key, { ...previous, completed: true });
          }
          continue;
        }
        const existing = client.getQueryData<readonly ReturnType<typeof toArea>[]>(write.key);
        if (existing === undefined || !existing.some((area) => area.id === write.value.id)) continue;
        const updated = toArea(write.value);
        client.setQueryData(write.key, existing.map((area) => area.id === updated.id
          ? newestArea(area, updated)
          : area));
      }
      continue;
    }
    if (effect.type === 'remove') {
      for (const key of effect.keys) {
        void client.removeQueries({ queryKey: key });
      }
    }
  }
}
