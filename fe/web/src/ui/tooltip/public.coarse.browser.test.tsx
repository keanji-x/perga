import { cleanup, render } from '@testing-library/react';
import { commands, page } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../styles/entry.css';
import { Tooltip } from './public.tsx';

afterEach(cleanup);

it('consults canOpen on touch and allows a second tap to dismiss', async () => {
  const canOpen = vi.fn(() => false);
  render(<Tooltip content="Action unavailable" canOpen={canOpen}>
    <button type="button" aria-disabled="true" data-testid="trigger">Save</button>
  </Tooltip>);
  const tap = () => commands.tap('[data-testid="trigger"]', true);
  const popup = page.getByRole('tooltip', { includeHidden: true });

  await tap();
  expect(canOpen).toHaveBeenCalledOnce();
  await expect.element(popup).not.toBeInTheDocument();

  canOpen.mockClear();
  canOpen.mockReturnValue(true);
  await tap();
  await expect.element(popup).toHaveTextContent('Action unavailable');
  // Wait for the tap, the effect on open, and the observer's initial resize delivery.
  await expect.poll(() => canOpen.mock.calls.length).toBeGreaterThanOrEqual(3);
  canOpen.mockClear();
  canOpen.mockReturnValue(false);
  await tap();
  await expect.element(popup).not.toBeInTheDocument();
  expect(canOpen).not.toHaveBeenCalled();
});
