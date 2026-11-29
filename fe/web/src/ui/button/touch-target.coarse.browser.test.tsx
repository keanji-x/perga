import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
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

it('toggles the explanation without activating a blocked button on touch', async () => {
  const save = vi.fn();
  const description = 'Fill out the title before saving';
  render(<Button label="Save" isDisabled tooltip={description} onClick={save} data-testid="blocked-save" />);

  const trigger = page.getByRole('button', { name: 'Save' });
  const tooltip = page.getByRole('tooltip', { name: description });
  await expect.element(trigger).toHaveAttribute('aria-disabled', 'true');
  await commands.tap('[data-testid="blocked-save"]', true);
  await expect.element(tooltip).toBeVisible();
  await commands.tap('[data-testid="blocked-save"]', true);
  await expect.element(tooltip).not.toBeInTheDocument();
  await commands.tap('[data-testid="blocked-save"]', true);
  await expect.element(tooltip).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(tooltip).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
});
