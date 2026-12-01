import '../../../styles/entry.css';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { CSSProperties } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { ConversationActivity } from '../../../../../core/domain/conversation.ts';
import { Drawer } from '../../../ui/drawer/public.tsx';
import { ChatComposer, ChatThread } from './public.tsx';
import { ContextRing } from './context-ring.tsx';
import { OutgoingMessage } from './outgoing-message.tsx';
import { PendingQueue } from './pending-queue.tsx';
import { ThreadStatusNotice } from './status-notice.tsx';

beforeEach(async () => { await commands.emulateReducedMotion(true); });
afterEach(async () => {
  cleanup(); document.documentElement.style.removeProperty('font-size');
  await commands.emulateReducedMotion(false);
  await page.viewport(1280, 800);
});

function completed(): ConversationActivity {
  return { id: 'search', author: 'activity', tool: null, verb: 'Searched the web', target: 'a-long-search-query',
    state: 'done', durationMs: 600000, detail: 'Search results', atMs: 1 };
}

it.each([
  [112, 16, false], [112, 16, true], [192, 32, false], [192, 32, true],
] as const)('keeps detail glyphs inside a %ipx column at %ipx text (grouped: %s)', (width, font, grouped) => {
  document.documentElement.style.fontSize = `${font}px`;
  const turns = [completed(), ...(grouped ? [{ ...completed(), id: 'other', verb: 'Thought' }] : [])];
  const { container } = render(<div style={{ width }}>
    <ChatThread canContinue={false} cards={{}} stalled={false}
      conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }} turns={turns} />
  </div>);
  const group = container.querySelector<HTMLElement>('[data-nc-entry]')!;
  if (grouped) fireEvent.click(group.querySelector<HTMLElement>(':scope > [aria-expanded]')!);
  const row = screen.getByText('Searched the web').parentElement!;
  const clip = grouped ? group.children[1].firstElementChild! : group;
  const bounds = clip.getBoundingClientRect();
  for (const svg of row.querySelectorAll('svg')) {
    const rect = svg.getBoundingClientRect();
    expect(svg.checkVisibility({ visibilityProperty: true })).toBe(true);
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
    expect(rect.right).toBeLessThanOrEqual(bounds.right + (grouped ? 1 : 5));
  }
  fireEvent.click(row);
  expect(screen.getByText('Search results').checkVisibility()).toBe(true);
});

it.each([[192, 20], [232, 32], [288, 16]])('separates status text and actions at %ipx / %ipx text before and after hover', async (width, font) => {
  document.documentElement.style.fontSize = `${font}px`;
  render(<div style={{ width }}><ThreadStatusNotice heading="Interrupted" clock={{ elapsedMs: 27000, timestamp: { kind: 'finished', atMs: 1000 } }}
    copyAction={{ id: 'copy', text: 'Reply', run: vi.fn().mockResolvedValue(undefined) }}
    regenerateAction={{ id: 'regenerate', run: vi.fn().mockResolvedValue(undefined) }}>
    <p>Interrupted details</p>
  </ThreadStatusNotice></div>);
  const meta = screen.getByRole('status', { name: 'Current response status' });
  const label = screen.getByText('Interrupted', { exact: true });
  const check = () => {
    const text = label.parentElement!.parentElement!.getBoundingClientRect();
    const actions = screen.getByRole('group', { name: 'Response actions' }).getBoundingClientRect();
    const overlapX = Math.min(text.right, actions.right) - Math.max(text.left, actions.left);
    const overlapY = Math.min(text.bottom, actions.bottom) - Math.max(text.top, actions.top);
    expect(overlapX <= 1 || overlapY <= 1).toBe(true);
    const bounds = meta.getBoundingClientRect();
    for (const button of screen.getByRole('group', { name: 'Response actions' }).querySelectorAll('button')) {
      const box = button.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(box.right).toBeLessThanOrEqual(bounds.right + 1);
      expect(box.height).toBeGreaterThanOrEqual(28);
      const svg = button.querySelector('svg')!.getBoundingClientRect();
      expect(Math.abs((svg.left + svg.right) / 2 - (box.left + box.right) / 2)).toBeLessThanOrEqual(1);
      expect(Math.abs((svg.top + svg.bottom) / 2 - (box.top + box.bottom) / 2)).toBeLessThanOrEqual(1);
    }
  };
  check(); await userEvent.hover(label); expect(meta.querySelector('time')).not.toBeNull(); check();
  const trigger = meta.querySelector<HTMLElement>('[aria-expanded]')!;
  await userEvent.click(trigger); expect(screen.getByText('Interrupted details').checkVisibility()).toBe(true); check();
});

it.each(['send', 'stop', 'image', 'edit'] as const)('keeps the %s action reachable beside context usage in a narrow composer', async (mode) => {
  const run = vi.fn();
  const { container } = render(<div style={{ width: 160 }}><ChatComposer onSend={run}
    onStop={mode === 'stop' ? run : undefined} allowEmptyText={mode === 'image'}
    draft={{ text: mode === 'image' ? '' : 'A draft', onChange: vi.fn() }}
    editing={mode === 'edit' ? { preview: 'Original message', onCancel: vi.fn() } : undefined}
    sendAdornment={<ContextRing usage={{ used_tokens: 5000, context_window: 10000, percent: 50, at_ms: 1 }} />} /></div>);
  const label = mode === 'stop' ? 'Stop' : mode === 'image' ? 'Send image' : mode === 'edit' ? 'Replace message' : 'Send';
  const button = screen.getByRole('button', { name: label });
  const bounds = container.querySelector('[data-nc-composer]')!.getBoundingClientRect();
  const box = button.getBoundingClientRect();
  expect(box.left).toBeGreaterThanOrEqual(bounds.left - 1);
  expect(box.right).toBeLessThanOrEqual(bounds.right + 1);
  if (mode !== 'image') {
    expect([box.width, box.height]).toEqual([28, 28]);
    expect(Number.parseFloat(getComputedStyle(button).borderTopLeftRadius)).toBeGreaterThanOrEqual(box.width / 2);
    const ring = screen.getByRole('img', { name: '5k of 10k in context' }).getBoundingClientRect();
    expect(box.left - ring.right).toBe(8);
    expect(box.top + box.height / 2).toBe(ring.top + ring.height / 2);
  }
  await userEvent.click(button); expect(run).toHaveBeenCalledTimes(1);
});

it.each([192, 280])('keeps long messages, code and tables inside a %ipx conversation column', (width) => {
  const word = 'long-path-segment-'.repeat(30);
  const reply = `A reply with https://example.invalid/${word}\n\n\`\`\`text\n${word}\n\`\`\`\n\n| File | Result |\n| --- | --- |\n| ${word} | Checked |`;
  const { container } = render(<div style={{ width }}><ChatThread canContinue={false} cards={{}} stalled={false}
    conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }}
    turns={[{ id: 'user', author: 'you', text: word, atMs: 1 }, { id: 'reply', author: 'agent', text: reply, atMs: 2 }]} /></div>);
  const thread = container.querySelector<HTMLElement>('[data-nc-thread]')!;
  expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth + 1);
  expect(screen.getByText('Checked').checkVisibility()).toBe(true);
});

it.each([
  { scene: 'wide drawer', width: 1120, viewport: 1280, sharesReadingLane: true, embedded: false },
  { scene: 'default drawer', width: 594, viewport: 1280, sharesReadingLane: false, embedded: false },
  { scene: 'narrow drawer', width: 280, viewport: 1280, sharesReadingLane: false, embedded: false },
  { scene: 'mobile conversation', width: 356, viewport: 390, sharesReadingLane: false, embedded: false },
  { scene: 'embedded reading', width: 780, viewport: 1280, sharesReadingLane: false, embedded: true },
])('lays out replies and outgoing messages in the $scene', async ({ width, viewport, sharesReadingLane, embedded }) => {
  await page.viewport(viewport, 800);
  const text = `${'Review the example, compare the results, and summarize what changed. '.repeat(12).trimEnd()}\nCheck https://example.invalid/${'long-path-segment-'.repeat(20)}`;
  const reply = 'I compared the results and found the expected changes in the transcript. '.repeat(8).trimEnd();
  const { container } = render(<div style={{ width }} data-nc-embedded-reading={embedded ? '' : undefined}>
    <ChatThread canContinue={false} cards={{}} stalled={false}
      conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }}
      turns={[
        { id: 'short', author: 'you', text: 'Review this.', atMs: 1 },
        { id: 'long', author: 'human', human: { userId: 'u1', displayName: 'Alex', messageId: 'm1', revision: 1 }, text, atMs: 2 },
        { id: 'reply', author: 'agent', text: reply, atMs: 3 },
      ]} />
  </div>);
  const short = screen.getByText('Review this.').getBoundingClientRect();
  const bubble = screen.getByText(text.replace('\n', ' '));
  const long = bubble.getBoundingClientRect();
  const attribution = screen.getByText('Alex').getBoundingClientRect();
  const paragraph = screen.getByText(reply).getBoundingClientRect();
  const measure = parseFloat(getComputedStyle(bubble).getPropertyValue('--measure-reading'));
  const thread = container.querySelector<HTMLElement>('[data-nc-thread]')!;
  const column = thread.getBoundingClientRect();

  expect(bubble.innerText).toBe(text);
  expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth + 1);
  expect(short.width).toBeLessThan(long.width);
  expect(Math.abs(short.right - long.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(attribution.right - long.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(paragraph.width - Math.min(column.width, measure))).toBeLessThanOrEqual(1);
  if (sharesReadingLane) {
    expect.soft(Math.abs(long.left - paragraph.left), 'shared leading edge').toBeLessThanOrEqual(1);
    expect.soft(Math.abs(long.right - paragraph.right), 'shared trailing edge').toBeLessThanOrEqual(1);
    expect(Math.abs((paragraph.left + paragraph.right) / 2 - (column.left + column.right) / 2), 'centered reading lane').toBeLessThanOrEqual(1);
  } else {
    expect(Math.abs(long.width - column.width * (embedded ? 0.78 : 0.84))).toBeLessThanOrEqual(1);
    expect(Math.abs(long.right - column.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(paragraph.left - column.left)).toBeLessThanOrEqual(1);
  }
});

it('keeps the outgoing preview edge stable when the thread mounts in the same wide drawer', async () => {
  await page.viewport(1440, 800);
  const text = 'Review the example and summarize the results. '.repeat(16).trimEnd();
  const reply = 'The example ran successfully and produced the expected results. '.repeat(40).trimEnd();
  const queued = 'Check the follow-up when ready.';
  const pending = <PendingQueue entries={[]} pendingInputCount={0} overflow={0} busy={false}
    sending={[{ id: 'pending', author: 'you', atMs: 3, text: queued, delivery: 'sending' }]}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={vi.fn()} />;
  const drawerStyle = { position: 'relative', inlineSize: 1280, blockSize: 500, '--conversation-span': '1166px' } as CSSProperties;
  const view = (admitted: boolean) => <div style={drawerStyle}><Drawer open title="Conversation" onClose={vi.fn()}>
    {admitted ? <ChatThread canContinue={false} cards={{}} stalled={false} pendingMessages={pending}
      conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }}
      turns={[{ id: 'user', author: 'you', text, atMs: 1 }, { id: 'reply', author: 'agent', text: reply, atMs: 2 }]} />
      : <><OutgoingMessage speaker="you" text={text} mobile={false} />{pending}</>}
  </Drawer></div>;
  const { container, rerender } = render(view(false));
  const preview = screen.getByText(text);
  const scroll = preview.closest('[data-nc-drawer-scroll]');
  const previewRight = preview.getBoundingClientRect().right;
  const pendingRight = screen.getByText(queued).getBoundingClientRect().right;

  rerender(view(true));

  const bubble = screen.getByText(text);
  const column = container.querySelector('[data-nc-thread]')!.getBoundingClientRect();
  expect(scroll).not.toBeNull();
  expect(bubble.closest('[data-nc-drawer-scroll]')).toBe(scroll);
  expect(column.width).toBeGreaterThan(1100);
  expect(Math.abs(bubble.getBoundingClientRect().right - previewRight), 'preview and committed message edge').toBeLessThanOrEqual(1);
  expect(Math.abs(pendingRight - column.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(screen.getByText(queued).getBoundingClientRect().right - column.right)).toBeLessThanOrEqual(1);
});
