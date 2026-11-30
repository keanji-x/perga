import { cleanup, render } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../../styles/entry.css';
import { WorkspaceFileOverlay } from './public.tsx';

afterEach(cleanup);

it.each([{ isComposing: true }, { keyCode: 229 }])('claims composing file viewer Escape %j', (ime) => {
  const close = vi.fn();
  const files = { readFile: () => Promise.resolve({ path: 'notes.txt', text: 'Notes', size: 5, truncated: false }),
    rawUrl: (path: string) => `/raw/${path}` };
  render(<WorkspaceFileOverlay path="notes.txt" files={files} wide onClose={close} />);
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...ime });
  document.querySelector('[data-nc-workspace-file-overlay]')!.dispatchEvent(event);
  expect(close).not.toHaveBeenCalled();
  expect(event.defaultPrevented).toBe(true);
});

it('opens zoomed media viewer for a report image and dismisses the lightbox before closing the viewer', async () => {
  const close = vi.fn();
  const dataPng = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="%234682b4"/></svg>';
  const readFile = vi.fn().mockResolvedValue({ path: '/repo/image.png', size: 0, text: '', truncated: false });
  render(<WorkspaceFileOverlay path="/repo/image.png" files={{ readFile, rawUrl: () => dataPng }}
    wide onClose={close} />);
  await expect.element(page.getByRole('img')).toBeVisible();
  await page.getByRole('button', { name: 'Inspect image.png' }).click();
  await expect.element(page.getByRole('dialog', { name: '/repo/image.png' })).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Zoom', exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('dialog', { name: '/repo/image.png' })).not.toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
});
