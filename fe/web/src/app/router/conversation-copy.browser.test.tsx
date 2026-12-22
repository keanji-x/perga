import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderSessionFixture } from './conversation-session-fixture.tsx';

afterEach(() => { vi.restoreAllMocks(); cleanup(); });

const button = (name: string) => page.getByRole('button', { name, exact: true });
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });

it('copies a child link without opening it and pastes it into the existing Primary draft', async () => {
  await page.viewport(1400, 900);
  const { sessions, requests } = renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  sessions[1].parentSessionId = sessions[0].id;
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const primary = button('Conversation Daily Planner conversation');
  await primary.click();
  const field = page.getByRole('combobox', { name: 'Message' });
  await field.fill('Ask for a review: ');
  await button('Close conversation').click();

  await button('Child conversations for Daily Planner conversation').click();
  const actions = button('Actions for conversation: Other conversation');
  await actions.click();
  await item('Copy').hover();
  await expect.element(item('Conversation link')).toBeVisible();
  expect(page.getByRole('menuitem', { name: /Track link/ }).query()).toBeNull();
  await item('Conversation link').click();
  expect(copy).toHaveBeenCalledExactlyOnceWith('perga://session/second-planner');
  await expect.element(actions).toHaveFocus();
  await expect.element(button('Conversation Other conversation')).toHaveTextContent('Copied');

  await primary.click();
  await field.click();
  await userEvent.keyboard('{End}');
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', copy.mock.calls[0][0]);
  field.element().dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(field).toHaveTextContent('Ask for a review: perga://session/second-planner');
  expect(requests.some(request => request.path.endsWith('/messages'))).toBe(false);
});

it('keeps the Primary Mail address distinct from the session ID in the keyboard menu', async () => {
  await page.viewport(1280, 844);
  renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const actions = button('Actions for conversation: Daily Planner conversation');
  (await actions.findElement()).focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(item('Rename conversation')).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}{ArrowRight}');
  await expect.element(page.getByRole('menuitem', { name: /Track link.*Mail.*Primary.*open Tracks/ })).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(copy).toHaveBeenCalledExactlyOnceWith('perga://track/daily');
  await expect.element(actions).toHaveFocus();

  await button('Conversation Daily Planner conversation').click();
  await button('Session actions').click();
  await item('Copy').hover();
  await item('Conversation ID').click();
  expect(copy).toHaveBeenLastCalledWith('daily-planner');
});

it('reports a denied clipboard write from a child header without offering Track mail', async () => {
  await page.viewport(1280, 844);
  renderSessionFixture({ initial: '/track/daily?panel=conversations' });
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Denied'));
  await button('Conversation Other conversation').click();
  await button('Session actions').click();
  await item('Copy').hover();
  await expect.element(item('Conversation ID')).toBeVisible();
  expect(page.getByRole('menuitem', { name: /Track link/ }).query()).toBeNull();
  await item('Conversation ID').click();
  expect(copy).toHaveBeenCalledExactlyOnceWith('second-planner');
  await expect.element(page.getByRole('status').filter({ hasText: 'Copy failed' })).toBeInTheDocument();
});
