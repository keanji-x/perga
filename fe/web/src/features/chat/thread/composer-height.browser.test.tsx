/* Real-browser geometry tests for context-aware CSS composer auto-growth across desktop, split, centered, mobile, and portal hosts. */
import '../../../styles/entry.css';
import { cleanup, render, screen } from '@testing-library/react';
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

const editableEl = () => document.querySelector<HTMLElement>('[contenteditable="true"]')!;

beforeEach(async () => {
  await page.viewport(1280, 900);
  await commands.emulateReducedMotion(true);
});

afterEach(async () => {
  cleanup();
  await commands.emulateReducedMotion(false);
});

it('auto-grows desktop drafts past 3 lines without premature scrolling, caps long drafts, and shrinks back when trimmed', async () => {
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
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(110);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);

  await userEvent.click(screen.getByRole('button', { name: 'Fill long' }));
  await expect.poll(() => editableEl().scrollHeight > editableEl().clientHeight + 2).toBe(true);
  expect(editableEl().clientHeight).toBeGreaterThan(220);
  expect(editableEl().clientHeight).toBeLessThanOrEqual(270);

  await userEvent.click(screen.getByRole('button', { name: 'Fill short' }));
  await expect.poll(() => editableEl().scrollHeight <= editableEl().clientHeight + 2).toBe(true);
  expect(editableEl().clientHeight).toBeLessThan(100);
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

it('gives centered empty conversations a spacious ceiling beyond 4 lines', async () => {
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
  const inputRect = editableEl().getBoundingClientRect();
  const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
  expect(inputRect.bottom).toBeLessThanOrEqual(sendRect.top + 1);
});

it('expands mobile composers past 3 lines up to the mobile cap', async () => {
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
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(80);
  expect(editableEl().scrollHeight).toBeLessThanOrEqual(editableEl().clientHeight + 2);

  await userEvent.click(screen.getByRole('button', { name: 'Fill mobile long' }));
  await expect.poll(() => editableEl().scrollHeight > editableEl().clientHeight + 2).toBe(true);
  expect(editableEl().clientHeight).toBeLessThanOrEqual(132);
});

it('clamps primary and inline companion drawers via container height so SplitEdge resizing never clips Send', async () => {
  function Scene({ mode }: Readonly<{ mode: 'primary' | 'companion' }>) {
    return (
      <div data-testid="split-stage" style={{ position: 'relative', width: 960, height: 800 }}>
        <Drawer
          open
          stacked
          companionVisible
          title="Lead"
          onClose={vi.fn()}
          companion={() => mode === 'companion' ? (
            <Drawer
              open
              inline
              title="Side Conversation"
              onClose={vi.fn()}
              footer={<ChatComposer onSend={vi.fn()} draft={{ text: lines(14), onChange: vi.fn() }} />}
            >
              <p>Side transcript</p>
            </Drawer>
          ) : <div>Companion terminal</div>}
          footer={mode === 'primary'
            ? <ChatComposer onSend={vi.fn()} draft={{ text: lines(14), onChange: vi.fn() }} />
            : undefined}
        >
          <p>Lead transcript</p>
        </Drawer>
      </div>
    );
  }

  // Primary drawer shrunk toward MIN_RATIO (~22%).
  const primary = render(<Scene mode="primary" />);
  const primarySplit = screen.getByRole('separator', { name: 'Resize panel split' });
  const primaryStage = screen.getByTestId('split-stage');
  const primaryStageBox = primaryStage.getBoundingClientRect();
  const primarySplitBox = primarySplit.getBoundingClientRect();
  await userEvent.dragAndDrop(primarySplit, primaryStage, {
    sourcePosition: { x: primarySplitBox.width / 2, y: primarySplitBox.height / 2 },
    targetPosition: { x: primarySplitBox.left + primarySplitBox.width / 2 - primaryStageBox.left, y: 180 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => {
    const drawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
    const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    return drawerRect.height < 250 && sendRect.bottom <= drawerRect.bottom + 1;
  }).toBe(true);
  primary.unmount();

  // Inline Side Conversation drawer shrunk toward MIN_RATIO (~25%).
  render(<Scene mode="companion" />);
  const sideSplit = screen.getByRole('separator', { name: 'Resize panel split' });
  const sideCard = screen.getByRole('region', { name: 'Side Conversation' });
  const sideStage = screen.getByTestId('split-stage');
  const sideStageBox = sideStage.getBoundingClientRect();
  const sideSplitBox = sideSplit.getBoundingClientRect();
  await userEvent.dragAndDrop(sideSplit, sideStage, {
    sourcePosition: { x: sideSplitBox.width / 2, y: sideSplitBox.height / 2 },
    targetPosition: { x: sideSplitBox.left + sideSplitBox.width / 2 - sideStageBox.left, y: 610 },
    force: true,
    steps: 6,
  });

  await expect.poll(() => {
    const cardRect = sideCard.getBoundingClientRect();
    const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    return cardRect.height < 250 && sendRect.bottom <= cardRect.bottom + 1;
  }).toBe(true);
});

it('adapts composer height automatically in CSS when RetainedPortal moves it from an embedded host into a compact Drawer', async () => {
  function Scene() {
    const [surface, setSurface] = useState<'embedded' | 'drawer'>('embedded');
    const [drawerHeight, setDrawerHeight] = useState(320);
    const [embeddedSlot, setEmbeddedSlot] = useState<HTMLDivElement | null>(null);
    const [drawerSlot, setDrawerSlot] = useState<HTMLDivElement | null>(null);

    return (
      <div>
        <button type="button" onClick={() => setSurface('drawer')}>Move to drawer</button>
        <button type="button" onClick={() => setDrawerHeight(260)}>Shrink drawer</button>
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
  await expect.poll(() => editableEl().clientHeight).toBeGreaterThan(220);

  await userEvent.click(screen.getByRole('button', { name: 'Move to drawer' }));
  await expect.poll(() => editableEl().clientHeight).toBeLessThanOrEqual(120);
  const drawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
  const sendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
  expect(sendRect.bottom).toBeLessThanOrEqual(drawerRect.bottom + 1);

  await userEvent.click(screen.getByRole('button', { name: 'Shrink drawer' }));
  await expect.poll(() => editableEl().clientHeight).toBeLessThanOrEqual(60);
  const tightDrawerRect = screen.getByRole('complementary', { name: 'Lead' }).getBoundingClientRect();
  const tightSendRect = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
  expect(tightSendRect.bottom).toBeLessThanOrEqual(tightDrawerRect.bottom + 1);
});
