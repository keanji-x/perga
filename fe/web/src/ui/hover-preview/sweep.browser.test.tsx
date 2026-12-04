import { StrictMode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import '../../styles/entry.css';
import { HoverPreview } from './public.tsx';

afterEach(async () => {
  await userEvent.unhover(document.body);
  cleanup();
  await commands.emulateReducedMotion(false);
});

function openPreviewLabels(): (string | null)[] {
  return Array.from(document.querySelectorAll('[data-nc-link-preview]'), node => node.getAttribute('aria-label'));
}

it.each(['pointer', 'focus'])('opens only the last preview when %s crosses six triggers before React commits', async input => {
  const seen = new Set<string>();
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element && record.oldValue === null) {
        const label = record.target.getAttribute('aria-label');
        if (label !== null) seen.add(label);
      }
    }
    for (const label of openPreviewLabels()) if (label !== null) seen.add(label);
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-nc-link-preview'] });
  try {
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
    expect(openPreviewLabels()).toEqual(['Preview: 5']);
    expect(Array.from(seen)).toEqual(['Preview: 5']);
  } finally {
    observer.disconnect();
  }
});

it('closes a focused preview when hovering a different sibling trigger', async () => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="First" trigger={() => <button>First</button>}>First body</HoverPreview></div>
    <div><HoverPreview title="Second" trigger={() => <button>Second</button>}>Second body</HoverPreview></div>
  </div>);
  act(() => { getByRole('button', { name: 'First' }).focus(); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: First']);

  await page.getByRole('button', { name: 'Second' }).hover();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Second']);
  expect(document.activeElement).toBe(getByRole('button', { name: 'First' }));
});

it('closes an earlier hovered preview even if its pointerleave was missed', async () => {
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="Alpha" trigger={() => <button>Alpha</button>}>Alpha body</HoverPreview></div>
    <div><HoverPreview title="Beta" trigger={() => <button>Beta</button>}>Beta body</HoverPreview></div>
  </div>);
  const alpha = getByRole('button', { name: 'Alpha' });
  const beta = getByRole('button', { name: 'Beta' });

  act(() => { alpha.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Alpha']);

  // Enter Beta without dispatching pointerout on Alpha.
  act(() => { beta.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Beta']);
});

it('keeps nested ancestor previews open while making sibling children exclusive', async () => {
  await page.viewport(1600, 1000);
  render(<div style={{ padding: 80 }}>
    <HoverPreview title="Parent" trigger={activate => <button onClick={activate}>Parent</button>}>
      <div><HoverPreview title="Child A" trigger={() => <button>Child A</button>}>Child A body</HoverPreview></div>
      <div><HoverPreview title="Child B" trigger={() => <button>Child B</button>}>Child B body</HoverPreview></div>
    </HoverPreview>
  </div>);

  await page.getByRole('button', { name: 'Parent' }).click();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent']);

  await page.getByRole('button', { name: 'Child A' }).hover();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child A']);

  await page.getByRole('button', { name: 'Child B' }).hover();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child B']);
});

it('does not prematurely close an open preview when brushing another trigger on the way to its card', async () => {
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="Active" trigger={() => <button>Active</button>}>Active body</HoverPreview></div>
    <div><HoverPreview title="Neighbor" trigger={() => <button>Neighbor</button>}>Neighbor body</HoverPreview></div>
  </div>);
  const active = getByRole('button', { name: 'Active' });
  const neighbor = getByRole('button', { name: 'Neighbor' });

  act(() => { active.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Active']);
  const card = document.querySelector<HTMLElement>('[aria-label="Preview: Active"][data-nc-link-preview]')!;

  // Leave Active, brush Neighbor briefly, then land inside Active's card within LEAVE_DELAY.
  act(() => {
    active.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: neighbor }));
    neighbor.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: active }));
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  act(() => {
    neighbor.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: card }));
    card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: neighbor }));
  });
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(openPreviewLabels()).toEqual(['Preview: Active']);
});

it('opens zero previews when pointer sweeps across all six triggers and exits the last before commit', async () => {
  const { getAllByRole } = render(<div>{Array.from({ length: 6 }, (_, i) =>
    <div key={i}><HoverPreview title={String(i)} trigger={() => <button>{i}</button>}>Summary</HoverPreview></div>,
  )}</div>);
  const buttons = getAllByRole('button');
  act(() => {
    for (const [i, button] of buttons.entries()) {
      button.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: buttons[i - 1] ?? null }));
      button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', movementY: 1 }));
      button.dispatchEvent(new PointerEvent('pointerout', {
        bubbles: true, pointerType: 'mouse', relatedTarget: buttons[i + 1] ?? document.body,
      }));
    }
  });
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(openPreviewLabels()).toEqual([]);
});

it('closes an entire nested preview stack when hovering or ArrowDown-opening an unrelated root sibling', async () => {
  await page.viewport(1600, 1000);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div>
      <HoverPreview title="Parent" trigger={activate => <button onClick={activate}>Parent</button>}>
        <HoverPreview title="Child" trigger={() => <button>Child</button>}>Child body</HoverPreview>
      </HoverPreview>
    </div>
    <div><HoverPreview title="Other" trigger={() => <button>Other</button>}>Other body</HoverPreview></div>
  </div>);

  await page.getByRole('button', { name: 'Parent' }).click();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent']);
  await page.getByRole('button', { name: 'Child' }).hover();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child']);

  // ArrowDown on an unrelated root sibling closes both Parent and Child synchronously.
  const other = getByRole('button', { name: 'Other' });
  act(() => {
    other.focus();
    other.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Other']);
});

it('cancels same-batch re-enter with Escape while ActiveHoverPreview is still mounted in retained exit', async () => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <HoverPreview title="Retained" trigger={activate => <button onClick={activate}>Retained</button>}>Retained body</HoverPreview>
  </div>);
  const trigger = getByRole('button', { name: 'Retained' });
  await page.getByRole('button', { name: 'Retained' }).click();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Retained']);
  const card = document.querySelector<HTMLElement>('[aria-label="Preview: Retained"]')!;

  // Close with normal motion so ActiveHoverPreview stays mounted in retained exit (phase === 'closed').
  act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
  expect(card.isConnected).toBe(true);
  expect(openPreviewLabels()).toEqual([]);

  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    trigger.dispatchEvent(escape);
  });
  expect(escape.defaultPrevented).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(openPreviewLabels()).toEqual([]);
});

it.each([false, true])('preserves a newer same-batch ArrowDown preview over an older queued sibling hover (strict=%s)', async strict => {
  await page.viewport(1400, 900);
  const content = <div style={{ padding: 80 }}>
    <div><HoverPreview title="Earlier" trigger={() => <button>Earlier</button>}>Earlier body</HoverPreview></div>
    <div><HoverPreview title="Later" trigger={() => <button>Later</button>}>Later body</HoverPreview></div>
  </div>;
  const { getByRole } = render(strict ? <StrictMode>{content}</StrictMode> : content);
  const earlier = getByRole('button', { name: 'Earlier' });
  const later = getByRole('button', { name: 'Later' });

  act(() => {
    later.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    earlier.focus();
    earlier.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Earlier']);
  await new Promise(resolve => setTimeout(resolve, 450));
  expect(openPreviewLabels()).toEqual(['Preview: Earlier']);
});

it('cancels a waiting sibling when re-entering an already-open preview', async () => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="Open" trigger={() => <button>Open</button>}>Open body</HoverPreview></div>
    <div><HoverPreview title="Waiting" trigger={() => <button>Waiting</button>}>Waiting body</HoverPreview></div>
  </div>);
  const open = getByRole('button', { name: 'Open' });
  const waiting = getByRole('button', { name: 'Waiting' });

  act(() => { open.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Open']);

  act(() => { waiting.focus(); });
  act(() => {
    open.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
    open.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
  });
  await new Promise(resolve => setTimeout(resolve, 450));
  expect(openPreviewLabels()).toEqual(['Preview: Open']);
});

it('unmounts active preview listeners cleanly after ArrowDown open and Escape close', async () => {
  await page.viewport(1400, 900);
  await commands.emulateReducedMotion(true);
  const claimListeners = new Set<EventListenerOrEventListenerObject>();
  const origAdd = document.addEventListener.bind(document);
  const origRemove = document.removeEventListener.bind(document);
  const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
    if (type === 'nc-preview-claim' && listener !== null) claimListeners.add(listener);
    origAdd(type, listener, options);
  });
  const removeSpy = vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
    if (type === 'nc-preview-claim' && listener !== null) claimListeners.delete(listener);
    origRemove(type, listener, options);
  });
  try {
    const { getByRole } = render(<div style={{ padding: 80 }}>
      <HoverPreview title="Keyboard" trigger={() => <button>Keyboard</button>}>Keyboard body</HoverPreview>
    </div>);
    const trigger = getByRole('button', { name: 'Keyboard' });
    act(() => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Keyboard']);
    expect(document.activeElement).toBe(getByRole('region', { name: 'Preview content: Keyboard' }));
    expect(claimListeners.size).toBe(1);

    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await expect.poll(() => openPreviewLabels()).toEqual([]);
    await expect.poll(() => claimListeners.size).toBe(0);
  } finally {
    addSpy.mockRestore();
    removeSpy.mockRestore();
  }
});

it.each(['arrowDown', 'focus'] as const)('keeps nested sibling %s ahead of an older queued child hover when focus reaches Parent', async action => {
  await page.viewport(1600, 1000);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <HoverPreview title="Parent" trigger={activate => <button onClick={activate}>Parent</button>}>
      <div><HoverPreview title="Child A" trigger={() => <button>Child A</button>}>Child A body</HoverPreview></div>
      <div><HoverPreview title="Child B" trigger={activate => <button onClick={activate}>Child B</button>}>Child B body</HoverPreview></div>
    </HoverPreview>
  </div>);
  await page.getByRole('button', { name: 'Parent' }).click();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent']);
  await page.getByRole('button', { name: 'Child B' }).click();
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child B']);

  const childA = getByRole('button', { name: 'Child A' });
  const childB = getByRole('button', { name: 'Child B' });
  // Move focus off Child B first (click focused it) so childB.focus() delivers a real focus event.
  act(() => { getByRole('button', { name: 'Parent' }).focus(); });
  act(() => {
    childA.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    childB.focus();
    if (action === 'arrowDown') childB.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child B']);
  await new Promise(resolve => setTimeout(resolve, 450));
  expect(openPreviewLabels()).toEqual(['Preview: Parent', 'Preview: Child B']);
});

it.each(['arrowFirstInDom', 'hoverFirstInDom'] as const)('allows a genuinely newer same-batch hover to open after an earlier ArrowDown (%s)', async order => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="First" trigger={() => <button>First</button>}>First body</HoverPreview></div>
    <div><HoverPreview title="Second" trigger={() => <button>Second</button>}>Second body</HoverPreview></div>
  </div>);
  const arrowTarget = getByRole('button', { name: order === 'arrowFirstInDom' ? 'First' : 'Second' });
  const hoverTarget = getByRole('button', { name: order === 'arrowFirstInDom' ? 'Second' : 'First' });
  const arrowLabel = order === 'arrowFirstInDom' ? 'Preview: First' : 'Preview: Second';
  const hoverLabel = order === 'arrowFirstInDom' ? 'Preview: Second' : 'Preview: First';

  act(() => {
    arrowTarget.focus();
    arrowTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    hoverTarget.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
  });
  await expect.poll(() => openPreviewLabels()).toEqual([arrowLabel]);
  await expect.poll(() => openPreviewLabels()).toEqual([hoverLabel]);
});

it('refreshes pending sequence when a second input arrives on the same pending trigger', async () => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="Target" trigger={() => <button>Target</button>}>Target body</HoverPreview></div>
    <div><HoverPreview title="Current" trigger={() => <button>Current</button>}>Current body</HoverPreview></div>
  </div>);
  const target = getByRole('button', { name: 'Target' });
  const current = getByRole('button', { name: 'Current' });

  act(() => { current.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Current']);

  act(() => {
    current.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: target }));
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: current }));
    current.focus();
    target.focus();
  });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Target']);
});

it('never leaves two unrelated previews open when an open preview re-enters in the same batch as a sibling ArrowDown', async () => {
  await page.viewport(1400, 900);
  const { getByRole } = render(<div style={{ padding: 80 }}>
    <div><HoverPreview title="Alpha" trigger={() => <button>Alpha</button>}>Alpha body</HoverPreview></div>
    <div><HoverPreview title="Beta" trigger={() => <button>Beta</button>}>Beta body</HoverPreview></div>
  </div>);
  const alpha = getByRole('button', { name: 'Alpha' });
  const beta = getByRole('button', { name: 'Beta' });

  act(() => { alpha.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })); });
  await expect.poll(() => openPreviewLabels()).toEqual(['Preview: Alpha']);

  act(() => { alpha.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body })); });
  act(() => {
    beta.focus();
    beta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    alpha.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }));
  });
  await new Promise(resolve => setTimeout(resolve, 450));
  expect(openPreviewLabels()).toEqual(['Preview: Beta']);
});
