import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Icon } from '../icon/public.tsx';
import { Button, IconButton } from './public.tsx';
import '../../styles/entry.css';

afterEach(cleanup);

it('gives adjacent compact actions separate touch-sized targets', () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  render(<div style={{ display: 'flex' }}>
    <Button label="Retry" size="sm" />
    <IconButton label="Close" icon={<Icon name="close" size="sm" />} size="sm" />
  </div>);

  const retry = screen.getByRole('button', { name: 'Retry' });
  const touchSize = Number.parseFloat(getComputedStyle(retry).getPropertyValue('--control-h-touch'));
  const retryBox = retry.getBoundingClientRect();
  const closeBox = screen.getByRole('button', { name: 'Close' }).getBoundingClientRect();
  for (const box of [retryBox, closeBox]) {
    expect(box.width, 'touch target width').toBeGreaterThanOrEqual(touchSize);
    expect(box.height, 'touch target height').toBeGreaterThanOrEqual(touchSize);
  }
  expect(retryBox.right).toBeLessThanOrEqual(closeBox.left);
});
