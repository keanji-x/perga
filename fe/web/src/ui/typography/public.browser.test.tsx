import { cleanup, render } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../styles/entry.css';
import { EllipsizedText } from './public.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each(['hover', 'focus'] as const)('shows the full label on %s only when it clips at the current width', async interaction => {
  const label = 'A label that only fits in the wider container';
  const view = render(<>
    <button type="button">Outside</button>
    <div data-testid="label-container" style={{ inlineSize: 400 }}><EllipsizedText tabIndex={0}>{label}</EllipsizedText></div>
  </>);
  const text = view.getByText(label);
  const host = text.parentElement!;
  const nativeScrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth')!;
  const measured = vi.fn();
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    if (this === text) measured();
    return nativeScrollWidth.get!.call(this) as number;
  });

  const outside = page.getByRole('button', { name: 'Outside' });
  const trigger = page.getByTestId('label-container').getByText(label, { exact: true });
  const popup = page.getByRole('tooltip', { includeHidden: true });
  for (const width of [400, 80, 400]) {
    if (interaction === 'hover') await outside.hover();
    else await outside.click();
    await expect.element(popup).not.toBeInTheDocument();

    host.style.inlineSize = `${width}px`;
    measured.mockClear();
    if (interaction === 'hover') await trigger.hover();
    else {
      await userEvent.tab();
      await expect.element(trigger).toHaveFocus();
    }
    await expect.poll(() => measured.mock.calls.length).toBeGreaterThan(0);

    if (width === 80) {
      await expect.element(popup).toBeVisible();
      await expect.element(popup).toHaveTextContent(label);
    }
    else {
      expect(text).not.toHaveAttribute('aria-describedby');
      await expect.element(popup).not.toBeInTheDocument();
    }
  }
});

it('dismisses the tooltip when the focused label widens enough to fit', async () => {
  const label = 'A label that only fits in the wider container';
  const view = render(<>
    <button type="button">Before label</button>
    <div data-testid="label-container" style={{ inlineSize: 80 }}><EllipsizedText tabIndex={0}>{label}</EllipsizedText></div>
  </>);
  const trigger = page.getByTestId('label-container').getByText(label, { exact: true });
  const popup = page.getByRole('tooltip', { includeHidden: true });
  await page.getByRole('button', { name: 'Before label' }).click();
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await expect.element(popup).toBeVisible();
  await expect.element(trigger).toHaveAttribute('aria-describedby', popup.element().id);

  view.getByTestId('label-container').style.inlineSize = '400px';

  await expect.element(trigger).not.toHaveAttribute('aria-describedby');
  await expect.element(popup).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it('dismisses the tooltip when the focused label changes to fit at the same width', async () => {
  const longLabel = 'A long status that overflows the available width';
  const fixture = (label: string) => <>
    <button type="button">Before label</button>
    <div data-testid="label-container" style={{ inlineSize: 80 }}><EllipsizedText tabIndex={0}>{label}</EllipsizedText></div>
  </>;
  const view = render(fixture(longLabel));
  const host = page.getByTestId('label-container');
  const trigger = host.getByText(longLabel, { exact: true });
  const popup = page.getByRole('tooltip', { includeHidden: true });
  await page.getByRole('button', { name: 'Before label' }).click();
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await expect.element(popup).toBeVisible();
  await expect.element(trigger).toHaveAttribute('aria-describedby', popup.element().id);
  const width = trigger.element().clientWidth;
  // Let ResizeObserver deliver its initial observation before changing the label.
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

  view.rerender(fixture('Ready'));

  const fitted = host.getByText('Ready', { exact: true });
  expect(fitted.element().clientWidth).toBe(width);
  await expect.element(fitted).not.toHaveAttribute('aria-describedby');
  await expect.element(popup).not.toBeInTheDocument();
  await expect.element(fitted).toHaveFocus();
});
