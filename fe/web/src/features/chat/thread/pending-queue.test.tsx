// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { PendingQueue } from './pending-queue.tsx';
afterEach(cleanup);
it('renders queued text with steer and withdraw only', async () => {
  const onDelete = vi.fn(() => Promise.resolve({ kind: 'done' as const }));
  const onSteer = vi.fn(() => Promise.resolve({ kind: 'done' as const }));
  const entry = { entry_id: 'message', text: '检查报告', rev: 1, queued_at_ms: 1, state: 'waiting' as const };
  render(<PendingQueue entries={[entry]} pendingInputCount={0} overflow={0} busy={false}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={onDelete} onSteer={onSteer} />);
  expect(screen.getByText('检查报告')).toBeTruthy();
  expect(screen.queryByText(/^From /)).toBeNull();
  expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Send now' }));
  expect(onSteer).toHaveBeenCalledWith(entry);
  await userEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
  expect(onDelete).toHaveBeenCalledWith(entry);
});
it('links only queued peers with a sender session', async () => {
  const onOpenRef = vi.fn();
  const peer = { entry_id: 'peer', text: 'Update', rev: 1, queued_at_ms: 1, state: 'waiting' as const, author_label: 'From Reviewer' };
  const deleted = { ...peer, entry_id: 'deleted', author_label: 'From Conversation' };
  render(<PendingQueue entries={[{ ...peer, author_session_id: 'sender' }, deleted]} onOpenRef={onOpenRef} pendingInputCount={0} overflow={0} busy={false}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={vi.fn()} />);
  expect(screen.getAllByRole('status').map(node => node.textContent)).toEqual(['Queued', 'Queued']);
  await userEvent.click(screen.getByRole('button', { name: 'From Reviewer' }));
  expect(onOpenRef).toHaveBeenCalledExactlyOnceWith({ kind: 'session', sessionId: 'sender' });
  expect(screen.getByText('From Conversation')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'From Conversation' })).toBeNull();
});

it('hides the empty queue', () => {
  render(<PendingQueue entries={[]} pendingInputCount={0} overflow={0} busy={false}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={() => Promise.resolve({ kind: 'done' })} />);
  expect(screen.queryByRole('region')).toBeNull();
});

it('allows withdrawing an unconfirmed input while keeping steer unavailable', async () => {
  const entry = { entry_id: 'unknown', text: 'Original unknown input', rev: 1, queued_at_ms: 1, state: 'unconfirmed' as const };
  const onDelete = vi.fn(() => Promise.resolve({ kind: 'done' as const }));
  render(<PendingQueue entries={[entry]} pendingInputCount={0} overflow={0} busy={false}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={onDelete} onSteer={vi.fn()} />);
  expect(screen.queryByRole('button', { name: 'Send now' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
  expect(onDelete).toHaveBeenCalledExactlyOnceWith(entry);
});
