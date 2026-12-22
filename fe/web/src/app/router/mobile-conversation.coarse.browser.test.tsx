import '../../styles/entry.css';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { ChatComposer } from '../../features/chat/thread/public.tsx';
import { PendingQueue, type PendingQueueProps } from '../../features/chat/thread/pending-queue.tsx';
import { useState } from '../../ui/state/public.ts';
import { ConversationSurface } from './conversation-surface.tsx';
import { renderSessionFixture } from './conversation-session-fixture.tsx';

declare module 'vitest/browser' {
  interface BrowserCommands { swipe(selector: string, distance: number): Promise<void> }
}
afterEach(() => { vi.restoreAllMocks(); cleanup(); });

it('copies a conversation ID by touch without opening the conversation', async () => {
  await page.viewport(390, 844);
  renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const tapCopy = async (name: string) => {
    await commands.tap('role=button[name="Actions for conversation: Other conversation"]');
    await commands.tap('role=menuitem[name="Copy"]');
    await commands.tap(`role=menuitem[name="${name}"]`);
  };
  await tapCopy('Conversation ID');
  expect(copy).toHaveBeenCalledExactlyOnceWith('second-planner');
  await expect.element(page.getByRole('button', { name: 'Actions for conversation: Other conversation' })).toHaveAttribute('title', 'Copied');
  expect(page.getByRole('dialog', { name: 'Other conversation' }).query()).toBeNull();

  copy.mockRejectedValueOnce(new Error('Denied'));
  await tapCopy('Conversation link');
  const failure = page.getByRole('alert');
  await expect.element(failure).toHaveTextContent('Copy failed');
  await expect.element(failure).toBeVisible();
});

it('scrolls messages with touch and only dismisses from the handle', async () => {
  await page.viewport(390, 844);
  const close = vi.fn();
  function TouchSurface() {
    const [open, setOpen] = useState(true);
    return <ConversationSurface mobileSheet open={open} title="Conversation" onClose={() => { close(); setOpen(false); }} footer={<input aria-label="Draft" />}>
      {Array.from({ length: 60 }, (_, index) => <p key={index}>Message {index}: 滑动正文不应关闭对话。</p>)}
    </ConversationSurface>;
  }
  render(<TouchSurface />);
  await expect.element(page.getByRole('dialog', { name: 'Conversation', exact: true })).toBeVisible();
  const panel = document.querySelector<HTMLElement>('[data-nc-mobile-chat-panel]')!;
  await expect.poll(() => panel.getAnimations().every(animation => animation.playState !== 'running')).toBe(true);
  const messages = document.querySelector<HTMLElement>('[data-nc-drawer-scroll]')!;
  await commands.swipe('[data-nc-mobile-chat-panel] header', 300);
  expect(close).not.toHaveBeenCalled();
  await commands.swipe('[data-nc-drawer-scroll]', 300);
  expect(close).not.toHaveBeenCalled();
  await commands.swipe('[data-nc-drawer-scroll]', -180);
  await expect.poll(() => messages.scrollTop).toBeGreaterThan(30);
  await commands.swipe('[data-nc-drawer-scroll]', 300);
  expect(close).not.toHaveBeenCalled();
  await commands.swipe('[data-nc-mobile-chat-panel] > [aria-hidden="true"]:first-child', 360);
  await expect.poll(() => close.mock.calls.length).toBe(1);
  await expect.poll(() => panel.closest('dialog')?.open ?? false).toBe(false);
});

it('keeps the real composer drawer queue controls tappable above a floating input', async () => {
  await page.viewport(390, 844);
  const onDelete = vi.fn<PendingQueueProps['onDelete']>(() => Promise.resolve({ kind: 'done' }));
  render(<ConversationSurface mobileSheet open title="Conversation" onClose={() => undefined}
    footer={<ChatComposer layout="mobile" disabled={false} onSend={() => undefined}
      drawer={<PendingQueue pendingInputCount={0} queueDisplayAccounting={{ displayed: [], suppressed: [] }} entries={[{ entry_id: 'queued', text: 'Queued question', rev: 0, queued_at_ms: 1 }]}
        overflow={0} busy={false}  onDelete={onDelete} />} />}>
    <p>Scroll behind the floating controls.</p>
  </ConversationSurface>);
  await expect.element(page.getByRole('dialog', { name: 'Conversation', exact: true })).toBeVisible();
  const panel = document.querySelector<HTMLElement>('[data-nc-mobile-chat-panel]')!;
  await expect.poll(() => panel.getAnimations().every(animation => animation.playState !== 'running')).toBe(true);
  const send = await page.getByRole('button', { name: 'Send', exact: true }).findElement();
  const { width, height } = send.getBoundingClientRect();
  expect([width, height]).toEqual([48, 48]);
  expect(Number.parseFloat(getComputedStyle(send).borderTopLeftRadius)).toBeGreaterThanOrEqual(width / 2);
  const control = await page.getByRole('button', { name: 'Withdraw', exact: true }).findElement();
  expect(getComputedStyle(control).pointerEvents).toBe('auto');
  await commands.tap('button[aria-label="Withdraw"]');
  await expect.poll(() => onDelete.mock.calls.length).toBe(1);
});
