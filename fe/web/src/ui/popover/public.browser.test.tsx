import { cleanup, render } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../styles/entry.css';
import { overlayStyles } from '../overlay/surface.ts';
import { Popover } from './public.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('leaves closed popup content unmounted and measures only while it is present', async () => {
  const nativeRects = Object.getOwnPropertyDescriptor(Element.prototype, 'getClientRects')!.value as (this: Element) => DOMRectList;
  const measure = vi.fn();
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    if (this.classList.contains(overlayStyles.positioner)) measure();
    return nativeRects.call(this);
  });
  const onAction = vi.fn();
  const fixture = (version: number) => <div data-version={version}>
    <Popover label="Options" content={<button type="button" data-testid="action" onClick={onAction}>Run</button>}>
      <button type="button">Open options</button>
    </Popover>
  </div>;

  const view = render(fixture(1));
  view.rerender(fixture(2));
  expect({ popup: view.queryByTestId('action'), measurements: measure.mock.calls.length })
    .toEqual({ popup: null, measurements: 0 });

  const trigger = page.getByRole('button', { name: 'Open options' });
  await trigger.click();
  await expect.element(page.getByRole('dialog', { name: 'Options' })).toBeVisible();
  await page.getByRole('button', { name: 'Run' }).click();
  expect(onAction).toHaveBeenCalledOnce();
  expect(measure).toHaveBeenCalled();

  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByTestId('action')).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();

  measure.mockClear();
  view.rerender(fixture(3));
  expect(view.queryByTestId('action')).toBeNull();
  expect(measure).not.toHaveBeenCalled();

  await trigger.click();
  await page.getByRole('button', { name: 'Close' }).click();
  await expect.element(page.getByTestId('action')).not.toBeInTheDocument();
});
