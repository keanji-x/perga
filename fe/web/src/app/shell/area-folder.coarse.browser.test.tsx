import '../../styles/entry.css';
import { setup } from './mobile-browser-fixture.tsx';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';

afterEach(cleanup);

it('opens the New area folder menu on a tap', async () => {
  await page.viewport(390, 844);
  setup('/');
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await page.getByRole('button', { name: 'New area', exact: true }).click();
  const folder = page.getByRole('button', { name: 'Default folder', exact: true });
  await expect.element(folder).toBeVisible();
  await commands.tap('[aria-label="Default folder"]');
  await expect.element(page.getByRole('menuitem', { name: 'Choose folder…', exact: true })).toBeVisible();
});
