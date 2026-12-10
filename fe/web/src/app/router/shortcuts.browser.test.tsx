import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { SHORTCUTS_KEY } from '../../../../core/keys/storage.ts';
import { createUiPreferences } from '../providers/ui-preferences.tsx';
import { createShortcutStore, SHORTCUT_COMMANDS, type ShortcutStorage } from '../shortcuts/public.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionReply } from './conversation-session-data.ts';
import { fixtureSessionSearchItem } from './session-contract-fixture.ts';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

function memStorage(): ShortcutStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
}

it('customizes shortcuts, validates, resolves bind/reset conflicts, cancels with Escape, rebinds Quick Open, and persists', async () => {
  await page.viewport(1440, 900);
  const storage = memStorage();
  const store = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage, win: window });
  const reply = (req: { path: string }) => {
    if (req.path.startsWith('/api/v1/sessions/search')) return sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: null });
    if (req.path.includes('/tracks/daily/files/search')) return sessionReply({ files: ['README.md'], truncated: false });
    return undefined;
  };
  renderSessionFixture({ initial: '/track/daily', shortcuts: store, reply });
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click();
  await expect.element(settings.getByRole('heading', { name: 'Shortcuts', level: 3 })).toBeVisible();

  const searchRec = settings.getByRole('button', { name: 'Search conversations shortcut', exact: true });
  const fileRec = settings.getByRole('button', { name: 'Open a file shortcut', exact: true });
  const reportRec = settings.getByRole('button', { name: 'Toggle report shortcut', exact: true });

  // Invalid bare key shows alert; Escape cancels recording without closing Settings.
  await searchRec.click();
  await userEvent.keyboard('k');
  await expect.element(settings.getByRole('alert')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(settings).toBeVisible();
  await expect.element(searchRec).not.toHaveTextContent('Press shortcut…');

  // Recording old Ctrl+K does not open Search; Ctrl+Shift+K updates label & storage.
  await searchRec.click();
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Search conversations' })).not.toBeInTheDocument();
  await searchRec.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await expect.element(searchRec).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);
  expect(storage.map.get(SHORTCUTS_KEY)).toContain('"search.open":"Control+Shift+K"');

  // Conflict Cancel keeps both; Replace reassigns Ctrl+Shift+K to Open a file and unbinds Search.
  await fileRec.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await expect.element(settings.getByText(/already assigned to Search conversations\./)).toBeVisible();
  await settings.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(searchRec).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);
  await fileRec.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await settings.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect.element(searchRec).toHaveTextContent('Not set');

  // Clear Toggle report, assign Ctrl+K to Open a file, Reset Search -> reset conflict -> Replace.
  await settings.getByRole('button', { name: 'Clear Toggle report shortcut', exact: true }).click();
  await expect.element(reportRec).toHaveTextContent('Not set');
  await fileRec.click();
  await userEvent.keyboard('{Control>}k{/Control}');
  await settings.getByRole('button', { name: 'Reset Search conversations shortcut', exact: true }).click();
  await expect.element(settings.getByText(/Default shortcut .* already assigned to Open a file\./)).toBeVisible();
  await settings.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect.element(fileRec).toHaveTextContent('Not set');

  // Rebind Open a file to Ctrl+Shift+K, close Settings, verify sidebar + Quick Open on /track/daily.
  await fileRec.click();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Search conversations', exact: true })).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  await userEvent.keyboard('{Control>}p{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Open a file' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Control>}{Shift>}k{/Shift}{/Control}');
  await expect.element(page.getByRole('dialog', { name: 'Open a file', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');

  // Fresh store preserves saved overrides; Reset all clears storage.
  cleanup(); document.getElementById('root')?.remove();
  const reloaded = createShortcutStore({ catalog: SHORTCUT_COMMANDS, storage, win: window });
  renderSessionFixture({ initial: '/settings/shortcuts', shortcuts: reloaded, reply });
  const reloadedSettings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect.element(reloadedSettings.getByRole('button', { name: 'Open a file shortcut', exact: true })).toHaveTextContent(/(Ctrl\+Shift\+K|⌃⇧K)/);
  await reloadedSettings.getByRole('button', { name: 'Reset all', exact: true }).click();
  expect(storage.map.has(SHORTCUTS_KEY)).toBe(false);
});

it('toggles the workspace sidebar with the current shortcut and the mouse', async () => {
  await page.viewport(1440, 900);
  const storage = memStorage();
  renderSessionFixture({ initial: '/track/daily', uiPreferences: createUiPreferences(storage) });
  const collapse = page.getByRole('button', { name: 'Collapse sidebar', exact: true });
  const expand = page.getByRole('button', { name: 'Expand sidebar', exact: true });

  await page.getByRole('button', { name: 'Conversation Other conversation', exact: true }).click();
  const composer = page.getByRole('combobox', { name: 'Message', exact: true });
  await composer.fill('Draft message');
  await userEvent.keyboard('{Control>}\\{/Control}');
  await expect.element(expand).toHaveAttribute('aria-keyshortcuts', 'Control+\\ Meta+\\');
  await expect.element(composer).toHaveFocus();
  expect(createUiPreferences(storage).railCollapsed()).toBe(true);
  await expand.click();
  await expect.element(collapse).toBeVisible();
  await collapse.click();
  await userEvent.keyboard('{Meta>}\\{/Meta}');
  await expect.element(collapse).toHaveAttribute('aria-keyshortcuts', 'Control+\\ Meta+\\');

  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click();
  await settings.getByRole('button', { name: 'Toggle sidebar shortcut', exact: true }).click();
  const customShortcut = '{Control>}{Shift>}y{/Shift}{/Control}';
  await userEvent.keyboard(customShortcut);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(collapse).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Y');
  await userEvent.keyboard(customShortcut);
  await expect.element(expand).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Y');
  expect(expand.element().getAttribute('title')).toMatch(/^Expand sidebar \((Ctrl\+Shift\+Y|⌃⇧Y)\)$/);
});
