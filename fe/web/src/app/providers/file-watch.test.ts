// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { createTrackWorkspaceFilesPort } from './directory.ts';
import { queryKeys } from './query-keys.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const client = new QueryClient();
  const transport: ApiTransportPort = { send: vi.fn() };
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
  const sources: Array<EventTarget & { url: string; close: () => void }> = [];
  vi.stubGlobal('EventSource', class extends EventTarget {
    close = vi.fn();
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      sources.push(this);
    }
  });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const visibility = (isHidden: boolean) => {
    hidden.mockReturnValue(isHidden);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const completeTurn = (trackId: string, at: number) => {
    client.setQueryData(queryKeys.trackDetail(trackId), {
      sessions: [{ id: `session-${trackId}`, lastNotifiableTurnAtMs: at }],
    });
  };
  return { transport, unauthorized, client, sources, visibility, completeTurn };
}

it('watches the encoded Report path while visible and reconnects on return', async () => {
  const { transport, unauthorized, client, sources, visibility } = setup();
  visibility(true);
  const changed = vi.fn();
  const files = createTrackWorkspaceFilesPort(transport, unauthorized, 'track/1', client);
  const stop = files.watch?.('a b/page.html', changed);
  try {
    expect(sources).toHaveLength(0);
    visibility(false);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(sources[0]?.url).toBe('/api/v1/tracks/track%2F1/files/watch?path=a%20b%2Fpage.html');

    sources[0]?.dispatchEvent(new Event('changed'));
    window.dispatchEvent(new Event('focus'));
    expect(changed).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(changed).toHaveBeenCalledTimes(3);

    visibility(true);
    expect(sources[0]?.close).toHaveBeenCalledOnce();
    sources[0]?.dispatchEvent(new Event('changed'));
    expect(changed).toHaveBeenCalledTimes(3);
    visibility(false);
    expect(sources).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(4);
  } finally {
    stop?.();
  }
  expect(sources[1]?.close).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event('focus'));
  expect(changed).toHaveBeenCalledTimes(4);
});

it('revalidates on automatic reconnect but skips the first open of each stream', () => {
  const { transport, unauthorized, client, sources, visibility } = setup();
  const changed = vi.fn();
  const files = createTrackWorkspaceFilesPort(transport, unauthorized, 'track', client);
  const stop = files.watch?.('page.html', changed);
  try {
    sources[0]?.dispatchEvent(new Event('open'));
    expect(changed).not.toHaveBeenCalled();
    sources[0]?.dispatchEvent(new Event('open'));
    expect(changed).toHaveBeenCalledTimes(1);

    visibility(true);
    sources[0]?.dispatchEvent(new Event('open'));
    expect(changed).toHaveBeenCalledTimes(1);
    visibility(false);
    expect(changed).toHaveBeenCalledTimes(2);
    sources[1]?.dispatchEvent(new Event('open'));
    expect(changed).toHaveBeenCalledTimes(2);
    sources[1]?.dispatchEvent(new Event('open'));
    expect(changed).toHaveBeenCalledTimes(3);
  } finally {
    stop?.();
  }
  sources[1]?.dispatchEvent(new Event('open'));
  expect(changed).toHaveBeenCalledTimes(3);
});

it('revalidates on the first focus when subscribed in a visible unfocused window', async () => {
  const { transport, unauthorized, client } = setup();
  const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const changed = vi.fn();
  const files = createTrackWorkspaceFilesPort(transport, unauthorized, 'track', client);
  const stop = files.watch?.('page.html', changed);
  try {
    // Let the subscription's mount turn finish before the user refocuses.
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();
    hasFocus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    stop?.();
  }
});

it.each(['/outside/log.txt', '~/log.txt'])('uses the same path for a workspace file watch and raw read of %s', path => {
  const { transport, unauthorized, client, sources } = setup();
  const files = createTrackWorkspaceFilesPort(transport, unauthorized, 'track', client);
  const stop = files.watch?.(path, vi.fn());
  try {
    expect(sources[0]?.url).toBe(`/api/v1/tracks/track/files/watch?path=${encodeURIComponent(path)}`);
    expect(sources[0]?.url).toBe(files.rawUrl(path).replace('/files/raw?', '/files/watch?'));
  } finally {
    stop?.();
  }
});

it('refreshes the workspace file on saves and owning Track completions', () => {
  const { transport, unauthorized, client, sources, completeTurn } = setup();
  const files = createTrackWorkspaceFilesPort(transport, unauthorized, 'track-1', client);
  completeTurn('track-1', 100);
  const fileChanged = vi.fn();
  const stopFile = files.watch?.('sub/file.ts', fileChanged);
  try {
    expect(sources).toHaveLength(1);
    expect(sources[0]?.url).toBe('/api/v1/tracks/track-1/files/watch?path=sub%2Ffile.ts');
    sources[0]?.dispatchEvent(new Event('changed'));
    expect(fileChanged).toHaveBeenCalledOnce();

    completeTurn('track-2', 110);
    completeTurn('track-1', 100);
    expect(fileChanged).toHaveBeenCalledOnce();
    completeTurn('track-1', 120);
    expect(fileChanged).toHaveBeenCalledTimes(2);
  } finally {
    stopFile?.();
  }
  completeTurn('track-1', 130);
  expect(fileChanged).toHaveBeenCalledTimes(2);
});
