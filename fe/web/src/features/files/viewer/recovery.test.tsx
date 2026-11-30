import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceFileOverlay } from './public.tsx';

afterEach(cleanup);

it('retries the same failed report file without leaving the report', async () => {
  const readFile = vi.fn().mockRejectedValueOnce(new Error('Permission denied: /repo/note.txt'))
    .mockResolvedValueOnce({ path: '/repo/note.txt', size: 8, text: 'restored', truncated: false });
  render(<WorkspaceFileOverlay path="/repo/note.txt" files={{ readFile, rawUrl: (path) => path }}
    wide onClose={() => {}} />);
  await screen.findByRole('alert');
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('restored')).toBeTruthy();
  expect(readFile.mock.calls).toEqual([['/repo/note.txt'], ['/repo/note.txt']]);
});

it('remounts a failed report image for a fresh load', async () => {
  const readFile = vi.fn().mockResolvedValue({ path: 'image.png', size: 0, text: '', truncated: false });
  render(<WorkspaceFileOverlay path="/repo/image.png" files={{ readFile, rawUrl: (path) => path }}
    wide onClose={() => {}} />);
  const image = await screen.findByRole('img');
  fireEvent.error(image);
  expect(screen.getByRole('alert').querySelector('span:not([aria-hidden])')?.textContent).toBe('Could not read this image.');
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('img')).not.toBe(image);
});

it('reports an image’s canonical path when the raw image loads', async () => {
  const alias = '/tmp/docs/folder/../image.png';
  const readFile = vi.fn().mockResolvedValue({ path: 'docs/image.png', size: 0, text: '', truncated: false });
  const onOpened = vi.fn();
  render(<WorkspaceFileOverlay path={alias} files={{ readFile, rawUrl: (path) => `/track-raw?path=${encodeURIComponent(path)}` }}
    wide onOpened={onOpened} onClose={() => {}} />);
  const image = await screen.findByRole('img', { name: 'docs/image.png' });
  expect(image.getAttribute('src')).toBe('/track-raw?path=docs%2Fimage.png');
  expect(readFile).toHaveBeenCalledWith(alias);
  expect(onOpened).not.toHaveBeenCalled();
  fireEvent.load(image);
  expect(onOpened).toHaveBeenCalledExactlyOnceWith('docs/image.png');
});

it('shows the read error when the image path cannot be resolved', async () => {
  const readFile = vi.fn().mockRejectedValue(new Error('Read failed'));
  const rawUrl = vi.fn();
  const onOpened = vi.fn();
  render(<WorkspaceFileOverlay path="image.png" files={{ readFile, rawUrl }}
    wide onOpened={onOpened} onClose={() => {}} />);
  await screen.findByRole('alert');
  expect(rawUrl).not.toHaveBeenCalled();
  expect(onOpened).not.toHaveBeenCalled();
});

it('renders standalone report images inside an interactive inspection button', async () => {
  const readFile = vi.fn().mockResolvedValue({ path: 'image.png', size: 0, text: '', truncated: false });
  render(<WorkspaceFileOverlay path="/repo/image.png" files={{ readFile, rawUrl: (path) => path }}
    wide onClose={() => {}} />);
  const trigger = await screen.findByRole('button', { name: 'Inspect image.png' });
  expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
});
