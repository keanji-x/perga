import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatList } from '../../features/chat/list/public.tsx';
import { terminalFixture, renderPage, track } from '../../features/track/page/test-fixtures.tsx';

afterEach(cleanup);

it('keeps both statuses and persistent actions visible in distinct columns on touch screens', async () => {
  await page.viewport(1000, 900);
  expect(matchMedia('(hover: none)').matches).toBe(true);
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  const openTerminal = vi.fn();
  renderPage({ onStartConversation: vi.fn(), onMarkAllConversationsRead: vi.fn(), onOpenCard: openTerminal, onDeleteCard: vi.fn(),
    track: track({ cards: { shell: 'working' } }),
    terminals: [terminalFixture({ id: 'shell', title: 'Shell' })],
    tasks: [
      { blockId: 'has-menu', key: 'Has menu', status: 'running', statusDetail: null, kind: 'codex', workerCardId: 'worker', state: 'ready', declaration: null, pendingReason: null },
      { blockId: 'no-menu', key: 'No menu', status: 'done', statusDetail: null, kind: 'codex', workerCardId: null, state: 'ready', declaration: null, pendingReason: null },
    ],
    conversationContextList: <ChatList context showTrack={false} onArchive={vi.fn().mockResolvedValue(undefined)} onOpen={vi.fn()} cards={{ chat: 'working' }} conversations={[
      { id: 'chat', provider: 'codex', trackId: 'w1', title: 'Chat', isLead: false, kind: 'agent', state: 'running', updatedAt: 1 },
    ]} />,
  });
  await userEvent.click(document.querySelector<HTMLElement>('[data-nc-work-inventory] button[aria-expanded]')!);
  const row = document.querySelector('[data-nc-row="tool:shell"]')!;
  const status = row.querySelector('button')!.lastElementChild!;
  const active = document.querySelector('[data-nc-row="task:has-menu"] button')!.lastElementChild!;
  const other = document.querySelector('[data-nc-row="task:no-menu"] button')!.lastElementChild!;
  const menu = page.getByRole('button', { name: 'Actions for Shell', exact: true }).element();
  expect(status.querySelector('svg[data-nc-activity="working"]')?.checkVisibility({ checkOpacity: true })).toBe(true);
  expect(menu.checkVisibility({ checkOpacity: true })).toBe(true);
  expect(status.getBoundingClientRect().right).toBeLessThan(menu.getBoundingClientRect().left);
  expect(other.getBoundingClientRect().right).toBeCloseTo(active.getBoundingClientRect().right, 2);
  const marker = page.getByRole('button', { name: 'Conversation Chat, working', exact: true }).element().querySelector('[data-nc-activity]')!;
  const slot = marker.parentElement!.getBoundingClientRect();
  const markerBox = marker.getBoundingClientRect();
  expect(active.getBoundingClientRect().left).toBeCloseTo(slot.left, 2);
  expect(status.getBoundingClientRect().left).toBeCloseTo(slot.left, 2);
  expect(active.closest('button')!.getBoundingClientRect().height).toBe(27);
  expect(getComputedStyle(active.closest('button')!).fontSize).toBe('12.5px');
  // The shared slot defines alignment; the rotating ring's painted box can be fractional.
  const read = page.getByRole('button', { name: 'Mark all read', exact: true }).element().getBoundingClientRect();
  expect((slot.left + slot.right) / 2).toBeCloseTo((read.left + read.right) / 2, 2);
  expect((markerBox.left + markerBox.right) / 2).toBeCloseTo((slot.left + slot.right) / 2, 2);
  expect(markerBox.left).toBeGreaterThanOrEqual(slot.left);
  expect(markerBox.right).toBeLessThanOrEqual(slot.right);
  const chatMenu = page.getByRole('button', { name: 'Actions for conversation: Chat', exact: true }).element();
  expect(slot.right).toBeLessThan(chatMenu.getBoundingClientRect().left);
  await page.getByRole('button', { name: 'Actions for conversation: Chat', exact: true }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Archive conversation', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await page.getByRole('button', { name: 'Actions for Shell', exact: true }).click();
  expect(status.querySelector('svg[data-nc-activity="working"]')?.checkVisibility({ checkOpacity: true })).toBe(true);
  await expect.element(page.getByRole('menuitem', { name: 'Delete terminal Shell', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await page.getByRole('button', { name: /^Shell/ }).click();
  expect(openTerminal).toHaveBeenCalledWith('shell');
});
