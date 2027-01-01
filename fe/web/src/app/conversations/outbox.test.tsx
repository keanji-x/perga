// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { TranscriptEntry } from '../../../../core/domain/conversation.ts';
import { serializeMessageWithRefs } from '../../../../core/domain/perga-ref.ts';
import { ConversationProvider, useConversationCommands } from './public.tsx';
import { useConversationOutbox } from './outbox.ts';
import { KeyedSendFailure } from '../../../../core/domain/conversation-delivery.ts';
import { sendPlannerInputOperation } from '../../../../core/domain/conversation-commands.ts';

afterEach(() => { cleanup(); vi.useRealTimers(); });
function setup(send = vi.fn().mockResolvedValue({ card_id: 'a', worker_session_id: 'a', entry_id: 'input', turnId: 'accepted-turn' }), queueIfBusy = false) {
  const initialProps: { serverEntries: readonly TranscriptEntry[] } = { serverEntries: [] };
  return { send, ...renderHook(({ serverEntries }) => ({ registry: useConversationCommands(), outbox: useConversationOutbox({
    cardId: 'a', send, serverEntries, liveReplies: [], stalled: false, queuesInput: queueIfBusy,
    queueIfBusy, pressed: () => {},
  }) }), { initialProps, wrapper: ({ children }: { children: ReactNode }) => <ConversationProvider>{children}</ConversationProvider> }) };
}
it('preserves the accepted turn and text preview until history supplies the matching message', async () => {
  const parsed = sendPlannerInputOperation('a', 'text', [], 'key').responseSchema.parse({ sessionId: 'a', messageId: 'input', delivery: 'accepted',
    turnId: 'accepted-turn', deliveryState: 'accepted', turnStatus: 'queued' });
  expect(parsed.turnId).toBe('accepted-turn');
  const { result, rerender } = setup(vi.fn().mockResolvedValue(parsed));
  await act(async () => { await result.current.outbox.send('a', 'text', [], true); });
  expect(result.current.registry.acceptedTurnOf('a')).toBe('accepted-turn');
  expect(result.current.registry.outboxOf('a')).toMatchObject([{ phase: 'accepted', messageId: 'input', queued: false }]);
  expect(result.current.outbox.view).toMatchObject({ sending: false, blocked: false, transcript: [{ text: 'text', localSend: true }] });

  const stored: TranscriptEntry = { id: 'stored', author: 'you', text: 'text', atMs: 1,
    human: { userId: 'owner', displayName: 'Owner', messageId: 'input', revision: 1 } };
  rerender({ serverEntries: [stored] });
  expect(result.current.outbox.view.transcript).toEqual([stored]);
  expect(result.current.registry.outboxOf('a')).toEqual([]);
});
it('clears a queued text receipt before any queue read observes the message', async () => {
  const receipt = sendPlannerInputOperation('a', 'queued text', [], 'key', false, true).responseSchema.parse({
    sessionId: 'a', messageId: 'input', delivery: 'queued',
  });
  const { result } = setup(vi.fn().mockResolvedValue(receipt), true);
  await act(async () => { await result.current.outbox.send('a', 'queued text', [], true, 'key'); });
  expect(result.current.registry.outboxOf('a')).toEqual([]);
  expect(result.current.outbox.unresolved).toEqual([]);
});
it.each(['reset', 'epoch'] as const)('fences permission-deferred sends on %s and restores intent', async boundary => {
  const { result, send } = setup();
  let release!: () => void;
  const permission = new Promise<void>(resolve => { release = resolve; });
  act(() => { result.current.registry.observeEpoch('a', 1); void result.current.registry.holdPermissionWrite('a', permission); });
  let delivery: Promise<void> | null = null;
  act(() => { delivery = result.current.outbox.send('a', 'retained', [], true); });
  expect(send).not.toHaveBeenCalled();
  act(() => { if (boundary === 'reset') result.current.registry.invalidateSends('a'); else result.current.registry.observeEpoch('a', 2); });
  await act(async () => { release(); await delivery; });
  expect(send).not.toHaveBeenCalled();
  expect(result.current.registry.composerOf('a').text).toBe('retained');
  expect(result.current.registry.outboxOf('a')).toEqual([]);
});
it('fences automatic retry timers and ignores late replies after reset', async () => {
  vi.useFakeTimers();
  const { result, send } = setup(vi.fn().mockRejectedValue(new Error('lost response')));
  let delivery: Promise<void> | null = null;
  await act(async () => { delivery = result.current.outbox.send('a', 'retry intent', [], true); await Promise.resolve(); });
  expect(send).toHaveBeenCalledOnce();
  act(() => { result.current.registry.invalidateSends('a'); });
  await act(async () => { await vi.runAllTimersAsync(); await delivery; });
  expect(send).toHaveBeenCalledOnce();
  expect(result.current.registry.composerOf('a').text).toBe('retry intent');
  expect(result.current.registry.outboxOf('a')).toEqual([]);
});

it('ignores a pre-reset successful reply without clearing restored draft or adopting old identity', async () => {
  let answer!: (value: { card_id: string; worker_session_id: string; entry_id: string; turnId: string }) => void;
  const pending = new Promise<{ card_id: string; worker_session_id: string; entry_id: string; turnId: string }>(resolve => { answer = resolve; });
  const { result } = setup(vi.fn(() => pending));
  let delivery: Promise<void> | null = null;
  act(() => { delivery = result.current.outbox.send('a', 'original', [], true); });
  act(() => { result.current.registry.invalidateSends('a'); });
  await act(async () => { answer({ card_id: 'a', worker_session_id: 'a', entry_id: 'old', turnId: 'old-turn' }); await delivery; });
  expect(result.current.registry.composerOf('a').text).toBe('original');
  expect(result.current.registry.acceptedTurnOf('a')).toBeNull();
});

it('waits for Undo and permission writes, keeping the new target for retries even without an initial target', async () => {
  const { result, send } = setup();
  send.mockRejectedValueOnce(new KeyedSendFailure(new Error('Try again'), 'refused'));
  const { registry, outbox } = result.current;
  let release!: () => void;
  const permission = new Promise<void>(resolve => { release = resolve; });
  void registry.holdPermissionWrite('a', permission);
  const undo = registry.holdUndoWrite('a', 0, 1, Promise.resolve({ epoch: 2 }));
  let delivery: Promise<void> | null = null;
  await act(async () => {
    delivery = outbox.send('a', 'edited', [], true, 'key');
    await undo;
  });
  expect(send).not.toHaveBeenCalled();
  await act(async () => { release(); await delivery; });
  expect(send).toHaveBeenCalledExactlyOnceWith('edited', [], 'key', false, { epoch: 2, queue: false });
  act(() => { expect(result.current.outbox.retrySend('key')).toBe(true); });
  await waitFor(() => expect(registry.outboxOf('a')[0].phase).toBe('accepted'));
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it('automatically restores text, refs and files without a retryable send after a rejected Undo', async () => {
  const { result, send } = setup();
  const { registry, outbox } = result.current;
  const refs = [{ kind: 'session', sessionId: 's', label: 'Review', quote: 'Quoted text' }] as const;
  const image = { id: 'file', url: 'blob:local', contentType: 'image/png', size: 1, file: new File(['a'], 'a.png') };
  registry.editComposer('a', () => ({ text: '', attachments: [image] }));
  const undo = registry.holdUndoWrite('a', 0, 1, Promise.reject(new Error('Undo refused')));
  await act(async () => {
    const delivery = outbox.send('a', serializeMessageWithRefs(refs, 'edited'), [image], true, 'key');
    await expect(undo).rejects.toThrow('Undo refused');
    await delivery;
  });
  expect(send).not.toHaveBeenCalled();
  expect(registry.undoWriteOf('a')).toBeUndefined();
  expect(registry.outboxOf('a')).toEqual([]);
  expect(result.current.outbox.retrySend('key')).toBe(false);
  expect(registry.composerOf('a')).toMatchObject({ text: 'edited', refs, attachments: [image] });
});
