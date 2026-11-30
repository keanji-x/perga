import '../../../styles/entry.css';

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { TerminalDto } from '../../../../../core/api/perga-v1.ts';
import { encodeTerminalInputFrame, TERMINAL_FRAME_PTY_DATA } from '../../../systems/terminal/protocol.ts';
import { workbenchSockets } from './socket-fixture.ts';
import { TerminalPane } from './terminal-pane.tsx';

// Load the real lazy xterm chunk before waiting for the first socket.
beforeAll(async () => { await import('../../../systems/terminal/xterm-view.tsx'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const terminalId = 'trm_reconnect';
const reconnect = () => page.getByRole('button', { name: 'Reconnect' });
const readBuffer = () => (window as Window & { __xtermDumps__?: Record<string, () => string> })
  .__xtermDumps__?.[terminalId]?.().trimEnd();

async function mountTerminal(status: TerminalDto['status'] = 'running') {
  await page.viewport(1200, 800);
  const { sockets, Socket } = workbenchSockets();
  vi.stubGlobal('WebSocket', Socket);
  const terminal: TerminalDto = { id: terminalId, trackId: 'trk_1', title: 'Shell', cwd: '/tmp', createdAtMs: 1, status };
  const { unmount } = render(<div style={{ display: 'flex', height: 600 }}>
    <TerminalPane terminal={terminal} visible focused onHide={vi.fn()} onRemove={vi.fn()} />
  </div>);
  await expect.poll(() => sockets.length).toBe(1);
  return { sockets, unmount };
}

it('keeps the buffer through a failed reconnect and replaces it with replay from the same terminal', async () => {
  const previousUrl = location.href;
  const url = new URL(previousUrl);
  url.searchParams.set('testMounts', '1');
  history.replaceState(history.state, '', url);
  try {
    const { sockets, unmount } = await mountTerminal();
    const fetchRequests = vi.spyOn(window, 'fetch');
    const disconnected = page.getByText('Disconnected', { exact: true });
    const [original] = sockets;
    const staleMessage = original.onmessage!;
    act(() => original.open('kept output\r\nlocal old tail'));
    await expect.poll(readBuffer).toBe('kept output\nlocal old tail');

    act(() => original.disconnect());
    await expect.element(disconnected).toBeVisible();
    await reconnect().click();
    await expect.poll(() => sockets.length).toBe(2);
    expect(readBuffer()).toBe('kept output\nlocal old tail');
    act(() => sockets[1].disconnect());
    await expect.element(reconnect()).toBeVisible();
    expect(readBuffer()).toBe('kept output\nlocal old tail');

    await reconnect().click();
    await expect.poll(() => sockets.length).toBe(3);
    expect(new URL(original.url).pathname).toBe(`/api/v1/terminals/${terminalId}/ws`);
    expect(sockets.map(socket => socket.url)).toEqual([original.url, original.url, original.url]);
    act(() => {
      sockets[2].open('kept output\r\nnew output');
      // Invoke the captured handler to exercise the guard for a queued stale frame.
      staleMessage({ data: encodeTerminalInputFrame('\r\nstale output') });
      sockets[2].output('\r\nlive output');
    });
    await expect.poll(readBuffer).toBe('kept output\nnew output\nlive output');
    await expect.element(disconnected).not.toBeInTheDocument();
    await expect.element(reconnect()).not.toBeInTheDocument();
    expect(fetchRequests).not.toHaveBeenCalled();
    expect(sockets.flatMap(socket => socket.sent).filter(frame => frame[0] === TERMINAL_FRAME_PTY_DATA)).toEqual([]);

    unmount();
    expect(readBuffer()).toBeUndefined();
    for (const socket of sockets) {
      expect(socket).toMatchObject({ readyState: 3, onopen: null, onmessage: null, onclose: null, onerror: null });
    }
  } finally {
    history.replaceState(history.state, '', previousUrl);
  }
});

it.each(['running', 'starting'] as const)('keeps the process exit after transport closes while REST says %s', async status => {
  const { sockets: [socket] } = await mountTerminal(status);
  act(() => { socket.open('finished'); socket.exit(23); });
  const exited = page.getByText('Session exited.', { exact: true });
  await expect.element(exited).toBeVisible();
  act(() => socket.disconnect());
  await expect.element(exited).toBeVisible();
  await expect.element(reconnect()).not.toBeInTheDocument();
});
