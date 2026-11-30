import '../../styles/entry.css';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { LoadingStatus } from './public.tsx';

afterEach(async () => { cleanup(); await commands.emulateReducedMotion(false); });

it.each([false, true])('delays the loading label (reduced motion: %s)', async reduced => {
  await commands.emulateReducedMotion(reduced);
  const { getByRole } = render(<LoadingStatus>Loading workspace…</LoadingStatus>);
  const status = getByRole('status');
  const opacity = () => getComputedStyle(status).opacity;
  expect(opacity()).toBe('0');

  // Seek Chromium's actual CSS animation so the boundary checks are frame-independent.
  const [reveal] = status.getAnimations();
  reveal.pause();
  reveal.currentTime = 149;
  expect(opacity()).toBe('0');
  reveal.currentTime = 151;
  if (reduced) {
    expect(opacity()).toBe('1');
  } else {
    expect(Number(opacity())).toBeGreaterThan(0);
    expect(Number(opacity())).toBeLessThan(1);
  }
  reveal.currentTime = 250;
  expect(opacity()).toBe('1');
});
