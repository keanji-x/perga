import { cleanup, fireEvent, render } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it } from 'vitest';
import '../../styles/entry.css';
import { usePortalLightbox, type LightboxMedia } from './public.tsx';

const image = Object.freeze({
  src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"/>',
  alt: 'Preview',
});

function Gallery({ media }: { media: LightboxMedia | readonly LightboxMedia[] }) {
  const lightbox = usePortalLightbox(media);
  return <>
    <button type="button" onClick={event => lightbox.open(0, event.currentTarget)}>Inspect</button>
    {lightbox.portal}
  </>;
}

afterEach(cleanup);

it('enlarges the image, closes on a backdrop click, and retires the open state when the last image disappears', async () => {
  const view = render(<Gallery media={image} />);
  const trigger = page.getByRole('button', { name: 'Inspect' });
  const dialog = page.getByRole('dialog', { name: 'Preview' });
  await trigger.click();
  const close = dialog.getByRole('button', { name: 'Close' });
  const zoom = dialog.getByRole('button', { name: 'Zoom' });
  await expect.element(close).toHaveFocus();
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  await expect.element(zoom).toHaveFocus();

  const photo = dialog.getByRole('img', { name: 'Preview' });
  const fitted = (await photo.findElement()).getBoundingClientRect();
  await zoom.click();
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'true');
  expect(photo.element().getBoundingClientRect().width).toBeGreaterThan(fitted.width);

  const surface = dialog.element();
  fireEvent.pointerDown(photo.element());
  fireEvent.click(surface);
  await expect.element(dialog).toBeVisible();
  await dialog.click({ position: { x: -2, y: -2 } });
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();

  await trigger.click();
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');
  view.rerender(<Gallery media={[]} />);
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  view.rerender(<Gallery media={[image]} />);
  await expect.element(dialog).not.toBeInTheDocument();
});

const images = Object.freeze([image, Object.freeze({
  src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="500" height="300"/>',
  alt: 'Second preview',
})]);

async function openGallery() {
  render(<Gallery media={images} />);
  await page.getByRole('button', { name: 'Inspect' }).click();
  return page.getByRole('dialog', { name: 'Media viewer' });
}

it('uses keyboard zoom and pans on both axes even while the toolbar has focus', async () => {
  const dialog = await openGallery();
  const zoom = dialog.getByRole('button', { name: 'Zoom' });
  const close = dialog.getByRole('button', { name: 'Close' });
  await expect.element(close).toHaveFocus();

  await userEvent.keyboard('+');
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'true');
  const stage = dialog.getByRole('region', { name: 'Zoomed image' }).element();
  const { scrollLeft, scrollTop } = stage;
  await userEvent.keyboard('{ArrowRight}{ArrowDown}');
  expect(stage.scrollLeft).toBeGreaterThan(scrollLeft);
  expect(stage.scrollTop).toBeGreaterThan(scrollTop);
  await userEvent.keyboard('{ArrowLeft}{ArrowUp}');
  expect(stage.scrollLeft).toBe(scrollLeft);
  expect(stage.scrollTop).toBe(scrollTop);
  await expect.element(close).toHaveFocus();
  await expect.element(dialog.getByText('1 / 2')).toBeVisible();

  await userEvent.keyboard('-');
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');
  await userEvent.keyboard('=');
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'true');
  await userEvent.keyboard('0{ArrowRight}');
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');
  await expect.element(dialog.getByText('2 / 2')).toBeVisible();

  await userEvent.keyboard('=');
  const zoomedStage = dialog.getByRole('region', { name: 'Zoomed image' }).element() as HTMLElement;
  zoomedStage.focus();
  await userEvent.keyboard('0{ArrowLeft}');
  await expect.element(dialog.getByText('1 / 2')).toBeVisible();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(dialog.getByText('2 / 2')).toBeVisible();
  expect(document.activeElement).toBe(zoomedStage);
});

it('zooms from an image double-click and reserves modified wheel input for the viewer', async () => {
  const dialog = await openGallery();
  const photo = dialog.getByRole('img', { name: 'Preview' });
  const zoom = dialog.getByRole('button', { name: 'Zoom' });
  await userEvent.dblClick(photo.element());
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'true');
  await userEvent.dblClick(photo.element());
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');

  expect(fireEvent.wheel(photo.element(), { deltaY: -40 })).toBe(true);
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');
  expect(fireEvent.wheel(photo.element(), { ctrlKey: true, deltaY: -40 })).toBe(false);
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'true');
  expect(fireEvent.wheel(photo.element(), { metaKey: true, deltaY: 40 })).toBe(false);
  await expect.element(zoom).toHaveAttribute('aria-pressed', 'false');
});

it('changes images on horizontal touch swipes only at fitted size', async () => {
  const dialog = await openGallery();
  const photo = () => dialog.getByRole('img').element();
  function swipe(dx: number, dy: number) {
    const target = photo();
    const touch = { pointerType: 'touch', pointerId: 1, isPrimary: true };
    const { x, y, width, height } = target.getBoundingClientRect();
    const clientX = x + width / 2;
    const clientY = y + height / 2;
    fireEvent.pointerDown(target, { ...touch, clientX, clientY });
    fireEvent.pointerUp(target, { ...touch, clientX: clientX + width * dx, clientY: clientY + height * dy });
  }

  swipe(-0.05, 0.4);
  await expect.element(dialog.getByText('1 / 2')).toBeVisible();
  swipe(-0.3, 0);
  await expect.element(dialog.getByText('2 / 2')).toBeVisible();
  await dialog.getByRole('button', { name: 'Zoom' }).click();
  swipe(0.3, 0);
  await expect.element(dialog.getByText('2 / 2')).toBeVisible();
  await userEvent.keyboard('0');
  swipe(0.3, 0);
  await expect.element(dialog.getByText('1 / 2')).toBeVisible();
});
