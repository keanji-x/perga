import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';
import { createShortcutStore, SHORTCUT_COMMANDS, type ShortcutStorage } from '../shortcuts/public.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionReply } from './conversation-session-data.ts';
import { fixtureSessionSearchItem } from './session-contract-fixture.ts';

afterEach(() => {
  cleanup();
  document.getElementById('root')?.remove();
});

function createMemoryStorage(): ShortcutStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

it('customizes, resolves conflicts, cancels recording with Escape, rebinds Quick Open, unbinds, resets, and persists end-to-end', async () => {
  await page.viewport(1440, 900);
  const storage = createMemoryStorage();
  const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage, win: window });
  const reply = (request: { path: string }) => {
    if (request.path.startsWith('/api/v1/sessions/search')) {
      return sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: null });
    }
    if (request.path.includes('/tracks/daily/files/search')) {
      return sessionReply({ files: ['README.md'], truncated: false });
    }
    return undefined;
  };

  renderSessionFixture({ initial: '/track/daily', shortcuts: store, reply });
  await expect.element(page.getByRole('button', { name: 'Open settings', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect.element(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click();
  await expect.element(settings.getByRole('heading', { name: 'Shortcuts', level: 3 })).toBeVisible();

  const searchRecorder = settings.getByRole('button', { name: 'Search conversations shortcut', exact: true });
  const fileRecorder = settings.getByRole('button', { name: 'Open a file shortcut', exact: true });
  const reportRecorder = settings.getByRole('button', { name: 'Toggle report shortcut', exact: true });
  await expect.element(searchRecorder).toBeVisible();
  await expect.element(fileRecorder).toBeVisible();
  await expect.element(reportRecorder).toBeVisible();

  // 1. Start recording on Search conversations, press old Ctrl+K -> must NOT open Search dialog!
  await searchRecorder.click();
  await expect.element(searchRecorder).toHaveTextContent('Press shortcut…');
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Search conversations' })).not.toBeInTheDocument();

  // 2. Record Ctrl+Shift+K for Search conversations.
  await searchRecorder.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await expect.element(searchRecorder).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);
  expect(storage.map.get(SHORTCUTS_KEY)).toContain('"search.open":["Control+Shift+K"]');

  // 3. Press Escape while recording Open a file -> cancels recording without closing Settings!
  await fileRecorder.click();
  await expect.element(fileRecorder).toHaveTextContent('Press shortcut…');
  await userEvent.keyboard('{Escape}');
  await expect.element(settings).toBeVisible();
  await expect.element(fileRecorder).not.toHaveTextContent('Press shortcut…');

  // 4. Close Settings, verify sidebar trigger updated aria-keyshortcuts & label,
  //    old Ctrl+K does NOT open Search, and new Ctrl+Shift+K DOES open Search.
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(settings).not.toBeInTheDocument();

  const sidebarTrigger = page.getByRole('button', { name: 'Search conversations', exact: true });
  await expect.element(sidebarTrigger).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+K');
  await expect.element(sidebarTrigger).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);

  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Search conversations' })).not.toBeInTheDocument();

  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  const searchDialog = page.getByRole('dialog', { name: 'Search conversations', exact: true });
  await expect.element(searchDialog).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(searchDialog).not.toBeInTheDocument();

  // 5. Reopen Settings -> Shortcuts, test conflict Replace: assign Ctrl+Shift+K to Open a file.
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await expect.element(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click();
  await expect.element(fileRecorder).toBeVisible();

  await fileRecorder.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await expect.element(settings.getByText(/already assigned to Search conversations\./)).toBeVisible();
  await settings.getByRole('button', { name: 'Replace', exact: true }).click();

  // Search conversations is now unbound; Open a file owns Ctrl+Shift+K.
  await expect.element(searchRecorder).toHaveTextContent('Not set');
  await expect.element(fileRecorder).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(settings).not.toBeInTheDocument();
  expect(sidebarTrigger.element().getAttribute('aria-keyshortcuts')).toBeNull();

  // Verify on the Track route that Ctrl+P no longer opens Quick Open, and Ctrl+Shift+K DOES open Quick Open!
  await userEvent.keyboard('{Control>}p{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Open a file' })).not.toBeInTheDocument();

  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  const quickOpen = page.getByRole('dialog', { name: 'Open a file', exact: true });
  await expect.element(quickOpen).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(quickOpen).not.toBeInTheDocument();

  // 6. Reload with a fresh store reading from the same storage -> persisted bindings survive.
  cleanup();
  document.getElementById('root')?.remove();
  const reloadedStore = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage, win: window });
  renderSessionFixture({ initial: '/settings/shortcuts', shortcuts: reloadedStore, reply });

  const reloadedSettings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect.element(reloadedSettings.getByRole('button', { name: 'Search conversations shortcut', exact: true }))
    .toHaveTextContent('Not set');
  await expect.element(reloadedSettings.getByRole('button', { name: 'Open a file shortcut', exact: true }))
    .toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);

  // 7. Reset all restores defaults and clears storage.
  await reloadedSettings.getByRole('button', { name: 'Reset all', exact: true }).click();
  await reloadedSettings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(reloadedSettings).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: 'Search conversations', exact: true }))
    .toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  expect(storage.map.has(SHORTCUTS_KEY)).toBe(false);
});
