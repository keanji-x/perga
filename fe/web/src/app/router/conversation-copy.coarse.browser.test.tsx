import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { renderSessionFixture } from './conversation-session-fixture.tsx';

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
