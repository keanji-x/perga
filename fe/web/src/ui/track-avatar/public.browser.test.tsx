import '../../styles/entry.css';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { TrackAvatar } from './public.tsx';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
});

it.each(['light', 'dark'] as const)('renders monochrome ink mask using theme token in %s mode', async (theme) => {
  await page.viewport(800, 600);
  document.documentElement.dataset.theme = theme;
  const view = render(<TrackAvatar seed="trk_render_1" size={24} active />);
  const root = view.container.querySelector<HTMLElement>('[data-nc-track-avatar]')!;
  const mask = root.firstElementChild as HTMLElement;
  const probe = document.createElement('span');
  probe.style.backgroundColor = 'var(--track-avatar-ink)';
  document.body.append(probe);
  const expectedInk = getComputedStyle(probe).backgroundColor;
  probe.remove();

  expect(root.getBoundingClientRect().width).toBe(24);
  expect(root.getBoundingClientRect().height).toBe(24);
  expect(getComputedStyle(mask).backgroundColor).toBe(expectedInk);
  expect(getComputedStyle(mask).maskImage).not.toBe('none');
});

it('applies explicit opacity precedence for quiet, active, and closed tones', async () => {
  await page.viewport(800, 600);
  const view = render(<TrackAvatar seed="trk_tone_1" size={22} active={false} tone="quiet" />);
  const root = view.container.querySelector<HTMLElement>('[data-nc-track-avatar]')!;
  expect(Number(getComputedStyle(root).opacity)).toBeCloseTo(0.64, 2);

  view.rerender(<TrackAvatar seed="trk_tone_1" size={22} active tone="quiet" />);
  expect(Number(getComputedStyle(root).opacity)).toBeCloseTo(0.98, 2);

  view.rerender(<TrackAvatar seed="trk_tone_1" size={22} active tone="closed" />);
  expect(Number(getComputedStyle(root).opacity)).toBeCloseTo(0.3, 2);
});
