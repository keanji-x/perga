import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import '../../styles/entry.css';
import { HoverPreview } from './public.tsx';

afterEach(cleanup);

it.each(['pointer', 'focus'])('opens only the last preview when %s crosses six triggers before React commits', async input => {
  const { getAllByRole } = render(<div>{Array.from({ length: 6 }, (_, i) =>
    <div key={i}><HoverPreview title={String(i)} trigger={() => <button>{i}</button>}>Summary</HoverPreview></div>,
  )}</div>);
  const buttons = getAllByRole('button');
  act(() => {
    for (const [i, button] of buttons.entries()) {
      if (input === 'focus') {
        button.focus();
        continue;
      }
      button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: buttons[i - 1] ?? null }));
      button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', movementY: 1 }));
      if (i < buttons.length - 1) button.dispatchEvent(new PointerEvent('pointerout', {
        bubbles: true, pointerType: 'mouse', relatedTarget: buttons[i + 1],
      }));
    }
  });
  await expect.poll(() => document.querySelector('[aria-label="Preview: 5"][data-nc-link-preview]')).toBeTruthy();
  expect(Array.from(document.querySelectorAll('[data-nc-link-preview]'), node => node.getAttribute('aria-label'))).toEqual(['Preview: 5']);
});
