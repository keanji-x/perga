/* Real-browser geometry and interaction tests for adaptive composer auto-growth and top-edge vertical resize. */
import '../../../styles/entry.css';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';

import { ChatComposer } from './public.tsx';
import { Drawer } from '../../../ui/drawer/public.tsx';
import { EmbeddedReadingHost } from '../../../ui/drawer/reading-host.tsx';
import { RetainedPortal } from '../../../ui/retained-portal/public.tsx';
import { useState } from '../../../ui/state/public.ts';

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `Line ${index + 1}: reviewing composer vertical space`).join('\n');
}

const composerEl = () => document.querySelector<HTMLElement>('[data-nc-composer]')!;
const editableEl = () => document.querySelector<HTMLElement>('[contenteditable="true"]')!;

beforeEach(async () => {
  await page.viewport(1280, 900);
  await commands.emulateReducedMotion(true);
});

afterEach(async () => {
  cleanup();
  await commands.emulateReducedMotion(false);
});

it('auto-grows desktop drafts past 3 lines without premature scrolling, caps long drafts, and clears overflow when trimmed', async () => {
  function Scene() {
    const [text, setText] = useState(lines(6));
    return (
      <div style={{ width: 640, height: 760, display: 'flex', flexDirection: 'column' }}>
        <div style={{ flex: 1 }} />
        <ChatComposer onSend={vi.fn()} draft={{ text, onChange: setText }} />
        <button type="button" onClick={() => setText(lines(22))}>Fill long</button>
        <button type="button" onClick={() => setText(lines(3))}>Fill short</button>
      </div>
    );
  }

  render(<Scene />);
  const handle = screen.getByRole('separator', { name: 'Resize message input' });
  await expect.poll(() => Number(handle.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
  expect(Number(handle.getAttribute('aria-valuemin'))).toBeGreaterThan(0);
  expect(Number(handle.getAttribute('aria-valuemax'))).toBeGreaterThan(Number(handle.getAttribute('aria-valuemin')));

  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(110);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);
  expect(composerEl().hasAttribute('data-nc-composer-overflow')).toBe(false);

  await userEvent.click(screen.getByRole('button', { name: 'Fill long' }));
  await expect.poll(() => editableEl().scrollHeight > editableEl().clientHeight + 2).toBe(true);
  expect(editableEl().clientHeight).toBeGreaterThan(220);
  expect(editableEl().clientHeight).toBeLessThanOrEqual(270);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-overflow')).toBe(true);

  await userEvent.click(screen.getByRole('button', { name: 'Fill short' }));
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-overflow')).toBe(false);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);
});

it('tightens auto-grow only when a stacked drawer actively displays its companion card', async () => {
  function Scene() {
    const [companionVisible, setCompanionVisible] = useState(false);
    return (
      <div style={{ position: 'relative', width: 960, height: 800 }}>
        <button type="button" onClick={() => setCompanionVisible(current => !current)}>Toggle companion</button>
        <Drawer
          open
          stacked
          companionVisible={companionVisible}
          title="Lead"
          onClose={vi.fn()}
          companion={() => <div>Companion terminal</div>}
          footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(12), onChange: vi.fn() }} />}
        >
          <p>Transcript</p>
        </Drawer>
      </div>
    );
  }

  render(<Scene />);
  // Stacked host with hidden companion keeps the full desktop auto-grow ceiling.
  expect(document.querySelector('[data-nc-drawer-split]')).toBeNull();
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(220);

  // Showing the companion activates split mode and tightens the ceiling.
  await userEvent.click(screen.getByRole('button', { name: 'Toggle companion' }));
  await expect.poll(() => document.querySelector('[data-nc-drawer-split]') !== null).toBe(true);
  await expect.poll(() => editableEl().clientHeight).toBeLessThanOrEqual(140);
  expect(editableEl().clientHeight).toBeGreaterThan(100);
  expect(editableEl().scrollHeight).toBeGreaterThan(editableEl().clientHeight + 2);
});

it('gives centered empty conversations a spacious ceiling beyond 4 lines and respects the 4-line floor on resize', async () => {
  render(
    <div style={{ width: 900, height: 900, display: 'flex', flexDirection: 'column' }}>
      <EmbeddedReadingHost
        id="empty-conv"
        label="Conversation"
        hidden={false}
        centeredFooter
        footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(12), onChange: vi.fn() }} />}
      >
        <div />
      </EmbeddedReadingHost>
    </div>,
  );

  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(200);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);

  // Keyboard step down cannot crush the centered input below its 4-line floor into the footer.
  const handle = screen.getByRole('separator', { name: 'Resize message input' });
  handle.focus();
  fireEvent.keyDown(handle, { key: 'ArrowUp' });
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  for (let i = 0; i < 10; i++) fireEvent.keyDown(handle, { key: 'ArrowDown' });
  const inputRect = editableEl().getBoundingClientRect();
  const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
  expect(inputRect.bottom).toBeLessThanOrEqual(sendRect.top + 1);
});

it('expands mobile composers past 3 lines up to the mobile cap and omits the desktop drag handle', async () => {
  await page.viewport(390, 844);
  function Scene() {
    const [text, setText] = useState(['Line 1', 'Line 2', 'Line 3', 'Line 4'].join('\n'));
    return (
      <div style={{ width: 390 }}>
        <ChatComposer layout="mobile" onSend={vi.fn()} draft={{ text, onChange: setText }} />
        <button type="button" onClick={() => setText(lines(12))}>Fill mobile long</button>
      </div>
    );
  }

  render(<Scene />);
  expect(screen.queryByRole('separator', { name: 'Resize message input' })).toBeNull();
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(80);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);

  await userEvent.click(screen.getByRole('button', { name: 'Fill mobile long' }));
  await expect.poll(() => editableEl().scrollHeight > editableEl().clientHeight + 2).toBe(true);
  expect(editableEl().clientHeight).toBeLessThanOrEqual(132);
});

it('supports real pointer drag resize, drag-down reset, double-click expand/reset with jitter tolerance, keyboard resize, and resets on send or A -> B -> A switch', async () => {
  const onSend = vi.fn();
  function Scene() {
    const [scope, setScope] = useState('card:a');
    const [text, setText] = useState(lines(4));
    return (
      <div data-nc-embedded-reading="" style={{ width: 640, height: 800, display: 'flex', flexDirection: 'column' }}>
        <div data-testid="stage" style={{ flex: 1 }}>
          <button type="button" onClick={() => setScope('card:b')}>Switch to B</button>
          <button type="button" onClick={() => setScope('card:a')}>Switch to A</button>
        </div>
        <ChatComposer
          commandScope={scope}
          onSend={onSend}
          draft={{ text, onChange: setText }}
          drawer={<div data-testid="floating-attachments" style={{ height: 48 }}>Attachment strip</div>}
        />
      </div>
    );
  }

  render(<Scene />);
  const field = editableEl();
  field.focus();
  expect(document.activeElement).toBe(field);

  const handle = screen.getByRole('separator', { name: 'Resize message input' });
  const attachments = screen.getByTestId('floating-attachments');
  // The handle anchors inside the well above the editable, never overlapping floating attachments.
  expect(handle.getBoundingClientRect().top).toBeGreaterThanOrEqual(attachments.getBoundingClientRect().bottom - 2);

  const before = field.getBoundingClientRect().height;
  const stage = screen.getByTestId('stage');
  const stageBox = stage.getBoundingClientRect();
  const handleBox = handle.getBoundingClientRect();

  // Real browser pointer drag upward by 150px keeps caret focus inside the editable.
  await userEvent.dragAndDrop(handle, stage, {
    sourcePosition: { x: handleBox.width / 2, y: handleBox.height / 2 },
    targetPosition: { x: handleBox.left + handleBox.width / 2 - stageBox.left, y: handleBox.top - 150 - stageBox.top },
    force: true,
    steps: 6,
  });

  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await expect.poll(() => field.getBoundingClientRect().height).toBeGreaterThan(before + 100);
  expect(document.activeElement).toBe(field);

  // Dragging downward past the reset threshold returns cleanly to auto-grow.
  const tallHandleBox = handle.getBoundingClientRect();
  await userEvent.dragAndDrop(handle, composerEl(), {
    sourcePosition: { x: tallHandleBox.width / 2, y: tallHandleBox.height / 2 },
    targetPosition: { x: tallHandleBox.width / 2, y: composerEl().getBoundingClientRect().height - 4 },
    force: true,
    steps: 6,
  });
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);

  // 1px pointer jitter before double-click must not pin manualHeightPx and cancel expand.
  const restingHandleBox = handle.getBoundingClientRect();
  fireEvent.pointerDown(handle, { pointerId: 9, button: 0, clientX: restingHandleBox.left + 20, clientY: restingHandleBox.top + 4 });
  fireEvent.pointerMove(handle, { pointerId: 9, clientX: restingHandleBox.left + 20, clientY: restingHandleBox.top + 3 });
  fireEvent.pointerUp(handle, { pointerId: 9, clientX: restingHandleBox.left + 20, clientY: restingHandleBox.top + 3 });
  expect(composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);

  // Double-click expands strictly above resting height; second double-click resets.
  expect(handle.getAttribute('title')).toBe('Drag to resize · double-click to expand');
  await userEvent.dblClick(handle);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await expect.poll(() => field.getBoundingClientRect().height).toBeGreaterThan(before + 80);
  expect(handle.getAttribute('title')).toBe('Drag to resize · double-click to reset');

  await userEvent.dblClick(handle);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);
  await expect.poll(() => Math.abs(field.getBoundingClientRect().height - before)).toBeLessThan(4);

  // Keyboard ArrowUp expands, Home resets; Enter toggles expand/reset.
  handle.focus();
  await userEvent.keyboard('{ArrowUp}');
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await expect.poll(() => field.getBoundingClientRect().height).toBeGreaterThan(before + 30);
  await userEvent.keyboard('{Home}');
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);

  // Sending resets manual height back to auto-grow.
  await userEvent.dblClick(handle);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(onSend).toHaveBeenCalledTimes(1);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);

  // Switching A -> B -> A must not resurrect A's previous manual height.
  await userEvent.dblClick(handle);
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Switch to B' }));
  await expect.poll(() => composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'Switch to A' }));
  expect(composerEl().hasAttribute('data-nc-composer-resized')).toBe(false);
});

it('clamps an expanded composer safely when a companion card opens into split mode', async () => {
  function Scene() {
    const [companionVisible, setCompanionVisible] = useState(false);
    return (
      <div style={{ position: 'relative', width: 960, height: 760 }}>
        <button type="button" onClick={() => setCompanionVisible(true)}>Open companion</button>
        <Drawer
          open
          stacked
          companionVisible={companionVisible}
          title="Lead"
          onClose={vi.fn()}
          companion={() => <div>Companion terminal</div>}
          footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(6), onChange: vi.fn() }} />}
        >
          <p>Transcript</p>
        </Drawer>
      </div>
    );
  }

  render(<Scene />);
  const handle = screen.getByRole('separator', { name: 'Resize message input' });
  await userEvent.dblClick(handle);
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(300);

  await userEvent.click(screen.getByRole('button', { name: 'Open companion' }));
  await expect.poll(() => editableEl().clientHeight).toBeLessThanOrEqual(240);
  const drawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
  const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
  expect(sendRect.bottom).toBeLessThanOrEqual(drawerRect.bottom + 1);
});

it('tracks SplitEdge resizing so shrinking never clips Send and enlarging unlocks manual height with matching ARIA bounds', async () => {
  function Scene() {
    return (
      <div data-testid="split-stage" style={{ position: 'relative', width: 960, height: 800 }}>
        <Drawer
          open
          stacked
          companionVisible
          title="Lead"
          onClose={vi.fn()}
          companion={() => <div>Companion terminal</div>}
          footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(14), onChange: vi.fn() }} />}
        >
          <p>Transcript</p>
        </Drawer>
      </div>
    );
  }

  render(<Scene />);
  const splitEdge = screen.getByRole('separator', { name: 'Resize panel split' });
  const composerHandle = screen.getByRole('separator', { name: 'Resize message input' });
  const stage = screen.getByTestId('split-stage');
  const stageBox = stage.getBoundingClientRect();

  // Drag SplitEdge upward to shrink the primary drawer near MIN_RATIO (~22%): auto-grown composer must not clip Send.
  const initialSplitBox = splitEdge.getBoundingClientRect();
  await userEvent.dragAndDrop(splitEdge, stage, {
    sourcePosition: { x: initialSplitBox.width / 2, y: initialSplitBox.height / 2 },
    targetPosition: { x: initialSplitBox.left + initialSplitBox.width / 2 - stageBox.left, y: 180 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => {
    const drawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
    const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    return drawerRect.height < 250 && sendRect.bottom <= drawerRect.bottom + 1;
  }).toBe(true);
  // Already capped at the cramped pane's ceiling: tooltip must not advertise double-click to expand.
  await expect.poll(() => composerHandle.getAttribute('title')).toBe('Drag to resize');

  // Expanding the composer manually inside a cramped split pane still keeps Send inside the card.
  composerHandle.focus();
  await userEvent.keyboard('{ArrowUp}{ArrowUp}{ArrowUp}');
  await expect.poll(() => {
    const drawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
    const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    return sendRect.bottom <= drawerRect.bottom + 1;
  }).toBe(true);

  // Drag SplitEdge downward to enlarge the primary drawer near MAX_RATIO (~75%): manual expansion tracks the larger pane.
  await userEvent.keyboard('{Home}');
  const highSplitBox = splitEdge.getBoundingClientRect();
  await userEvent.dragAndDrop(splitEdge, stage, {
    sourcePosition: { x: highSplitBox.width / 2, y: highSplitBox.height / 2 },
    targetPosition: { x: highSplitBox.left + highSplitBox.width / 2 - stageBox.left, y: 620 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => Number(composerHandle.getAttribute('aria-valuemax'))).toBeGreaterThan(300);
  await userEvent.dblClick(composerHandle);
  await expect.poll(() => editableEl().getBoundingClientRect().height).toBeGreaterThan(260);
  await expect.poll(() => {
    const rendered = Math.round(editableEl().getBoundingClientRect().height);
    const ariaNow = Number(composerHandle.getAttribute('aria-valuenow'));
    return Math.abs(rendered - ariaNow);
  }).toBeLessThanOrEqual(2);
});

it('rebinds ResizeObserver and bounds when RetainedPortal moves a mounted ChatComposer across real ReadingHost surfaces', async () => {
  function Scene() {
    const [surface, setSurface] = useState<'embedded' | 'drawer'>('embedded');
    const [drawerHeight, setDrawerHeight] = useState(460);
    const [embeddedSlot, setEmbeddedSlot] = useState<HTMLDivElement | null>(null);
    const [drawerSlot, setDrawerSlot] = useState<HTMLDivElement | null>(null);

    return (
      <div>
        <button type="button" onClick={() => setSurface('drawer')}>Move to drawer</button>
        <button type="button" onClick={() => setDrawerHeight(300)}>Shrink drawer</button>
        <div style={{ width: 640, height: 860, display: surface === 'embedded' ? 'flex' : 'none', flexDirection: 'column' }}>
          <EmbeddedReadingHost
            id="embedded-host"
            label="Conversation"
            hidden={surface !== 'embedded'}
            footer={<div ref={setEmbeddedSlot} />}
          >
            <p>Transcript</p>
          </EmbeddedReadingHost>
        </div>
        <div style={{ position: 'relative', width: 960, height: drawerHeight }}>
          <Drawer
            open={surface === 'drawer'}
            title="Lead"
            onClose={vi.fn()}
            footer={<div ref={setDrawerSlot} />}
          >
            <p>Transcript</p>
          </Drawer>
        </div>
        <RetainedPortal active destination={surface === 'embedded' ? embeddedSlot : drawerSlot}>
          <ChatComposer onSend={vi.fn()} draft={{ text: lines(12), onChange: vi.fn() }} />
        </RetainedPortal>
      </div>
    );
  }

  render(<Scene />);
  const handle = await screen.findByRole('separator', { name: 'Resize message input' });
  await expect.poll(() => Number(handle.getAttribute('aria-valuemax'))).toBeGreaterThan(450);

  await userEvent.click(screen.getByRole('button', { name: 'Move to drawer' }));
  await expect.poll(() => Number(handle.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(260);

  // Live resizes of the new host must immediately flow through the rebound ResizeObserver.
  await userEvent.click(screen.getByRole('button', { name: 'Shrink drawer' }));
  await expect.poll(() => Number(handle.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(140);
  await expect.poll(() => editableEl().getBoundingClientRect().height).toBeLessThanOrEqual(140);
});

it('tracks inline companion Drawer geometry across SplitEdge resizes without clipping Side Conversation Send', async () => {
  function Scene() {
    return (
      <div data-testid="side-split-stage" style={{ position: 'relative', width: 960, height: 800 }}>
        <Drawer
          open
          stacked
          companionVisible
          title="Lead"
          onClose={vi.fn()}
          companion={() => (
            <Drawer
              open
              inline
              title="Side Conversation"
              onClose={vi.fn()}
              footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(14), onChange: vi.fn() }} />}
            >
              <p>Side transcript</p>
            </Drawer>
          )}
        >
          <p>Lead transcript</p>
        </Drawer>
      </div>
    );
  }

  render(<Scene />);
  const splitEdge = screen.getByRole('separator', { name: 'Resize panel split' });
  const sideCard = screen.getByRole('region', { name: 'Side Conversation' });
  const composerHandle = screen.getByRole('separator', { name: 'Resize message input' });
  const stage = screen.getByTestId('side-split-stage');
  const stageBox = stage.getBoundingClientRect();

  // Drag SplitEdge downward so the inline companion card shrinks near MIN_RATIO (~25%).
  const initialSplitBox = splitEdge.getBoundingClientRect();
  await userEvent.dragAndDrop(splitEdge, stage, {
    sourcePosition: { x: initialSplitBox.width / 2, y: initialSplitBox.height / 2 },
    targetPosition: { x: initialSplitBox.left + initialSplitBox.width / 2 - stageBox.left, y: 610 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => {
    const cardRect = sideCard.getBoundingClientRect();
    const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    return cardRect.height < 250 && sendRect.bottom <= cardRect.bottom + 1;
  }).toBe(true);
  await expect.poll(() => Number(composerHandle.getAttribute('aria-valuemax'))).toBeLessThanOrEqual(140);

  // Drag SplitEdge upward to enlarge the companion card: aria-valuemax unlocks cleanly.
  const lowSplitBox = splitEdge.getBoundingClientRect();
  await userEvent.dragAndDrop(splitEdge, stage, {
    sourcePosition: { x: lowSplitBox.width / 2, y: lowSplitBox.height / 2 },
    targetPosition: { x: lowSplitBox.left + lowSplitBox.width / 2 - stageBox.left, y: 200 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => Number(composerHandle.getAttribute('aria-valuemax'))).toBeGreaterThan(280);
});

it('cancels an active drag cleanly when ChatComposer becomes disabled mid-drag', async () => {
  function Scene() {
    const [disabled, setDisabled] = useState(false);
    return (
      <div style={{ width: 640, height: 800, display: 'flex', flexDirection: 'column' }}>
        <button type="button" onClick={() => setDisabled(true)}>Disable composer</button>
        <div style={{ flex: 1 }} />
        <ChatComposer disabled={disabled} onSend={vi.fn()} draft={{ text: lines(4), onChange: vi.fn() }} />
      </div>
    );
  }

  render(<Scene />);
  const handle = screen.getByRole('separator', { name: 'Resize message input' });
  const box = handle.getBoundingClientRect();
  fireEvent.pointerDown(handle, { pointerId: 12, button: 0, clientX: box.left + 20, clientY: box.top + 4 });
  fireEvent.pointerMove(handle, { pointerId: 12, clientX: box.left + 20, clientY: box.top - 40 });
  await expect.poll(() => handle.hasAttribute('data-nc-resizing')).toBe(true);

  await userEvent.click(screen.getByRole('button', { name: 'Disable composer' }));
  await expect.poll(() => handle.hasAttribute('data-nc-resizing')).toBe(false);
  expect(handle.getAttribute('aria-disabled')).toBe('true');

  // Trailing pointerup from the cancelled pointer must not re-commit a drag height.
  fireEvent.pointerUp(handle, { pointerId: 12, clientX: box.left + 20, clientY: box.top - 80 });
  expect(handle.hasAttribute('data-nc-resizing')).toBe(false);
});
