import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it } from 'vitest';
import type { ApiRequest } from '../../../../core/api/types.ts';
import { createReadReceiptsKernel } from '../providers/read-receipts-fixture.tsx';
import { AREA, setup } from './mobile-browser-fixture.tsx';

afterEach(() => { cleanup(); delete document.documentElement.dataset.theme; });

it.each(['area Product', 'Pinned'])('loads the hovered Track Report in %s on demand and opens it only on activation', async (groupName) => {
  await page.viewport(1400, 900);
  const requests: ApiRequest[] = [];
  const receipts = createReadReceiptsKernel({ receipts: [
    { kind: 'track', targetId: 'w1', readThroughMs: 0, manualUnread: true },
  ] });
  const router = setup('/track/w2', AREA.name, request => requests.push(request), receipts);
  const group = page.getByRole('group', { name: groupName, exact: true });
  const target = group.getByRole('button', { name: /^Track Responsive mobile UI/ });
  await expect.element(target).toBeVisible();
  expect(requests.some(request => request.path === '/api/v1/tracks/w1')).toBe(false);

  await target.hover();
  const preview = page.getByRole('dialog', { name: 'Preview: Responsive mobile UI' });
  await expect.element(preview.getByRole('heading', { name: 'Mobile workspace direction' })).toBeVisible();
  await expect.element(preview.getByText('Responsive mobile UI', { exact: true })).toHaveAttribute('title', 'Responsive mobile UI');
  expect(requests.filter(request => request.path === '/api/v1/tracks/w1')).toHaveLength(1);
  expect(router.state.location.pathname).toBe('/track/w2');
  expect(receipts.stored('track', 'w1')?.manualUnread).toBe(true);

  await preview.getByRole('button', { name: 'Open report', exact: true }).click();
  await expect.poll(() => router.state.location.pathname).toBe('/track/w1');
  await expect.element(preview).not.toBeInTheDocument();
  await expect.poll(() => receipts.stored('track', 'w1')?.manualUnread).toBe(false);
});

it('shows an empty Report from the keyboard and returns focus on Escape', async () => {
  await page.viewport(1400, 900);
  const router = setup('/track/w1', AREA.name, undefined, createReadReceiptsKernel());
  const area = page.getByRole('group', { name: 'area Product', exact: true });
  const target = area.getByRole('button', { name: 'Track Remote access', exact: true });
  await expect.element(target).toBeVisible();
  (target.element() as HTMLButtonElement).focus();
  await userEvent.keyboard('{ArrowDown}');

  const preview = page.getByRole('dialog', { name: 'Preview: Remote access' });
  await expect.element(preview.getByText('No report text yet.')).toBeVisible();
  await expect.element(preview.getByRole('region', { name: 'Preview content: Remote access' })).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(preview).not.toBeInTheDocument();
  await expect.element(target).toHaveFocus();
  expect(router.state.location.pathname).toBe('/track/w1');

  await area.getByRole('button', { name: 'Actions for track Remote access' }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Mark as unread' })).toBeVisible();
});
