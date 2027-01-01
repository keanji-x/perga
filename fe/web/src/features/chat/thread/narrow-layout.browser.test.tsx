import '../../../styles/entry.css';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { CSSProperties, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { SYSTEM_PRESENTATION_LABELS, type Conversation, type ConversationActivity, type TranscriptEntry } from '../../../../../core/domain/conversation.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Drawer } from '../../../ui/drawer/public.tsx';
import { EmbeddedReadingHost } from '../../../ui/drawer/reading-host.tsx';
import { ChronologyFold, ChronologyLine } from '../../../ui/thread/chronology.tsx';
import { CrossSessionAttention } from './activity-switcher.tsx';
import { ChatComposer, ChatFooterNotice, ChatThread } from './public.tsx';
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

it('shows the peer label only under its message without overflowing a narrow thread', () => {
  const displayName = `From Track "${'Release'.repeat(12)}" · Lead`;
  render(<div style={{ width: 240 }}>
    <ChatThread canContinue={false} cards={{}} stalled={false}
      conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }}
      turns={[
        { id: 'owner', author: 'you', text: 'My question', atMs: 1 },
        { id: 'peer', author: 'human', human: { userId: 'peer', displayName, messageId: 'm1', revision: 1 },
          text: 'Release details', atMs: 2 },
      ]} />
  </div>);
  const label = screen.getByText(displayName);
  expect(label.checkVisibility()).toBe(true);
  expect(label.closest('[data-nc-entry]')?.textContent).toContain('Release details');
  expect(screen.queryByText('Owner')).toBeNull();
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth + 1);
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

it('aligns untitled status metadata and the status chevron with chronology labels', () => {
  const leading = <ActivityIndicator state="working" />;
  render(<div style={{ width: 540 }}>
    <ChronologyLine>Tool label</ChronologyLine>
    <ChronologyFold summary="Fold label" open={false} onOpenChange={vi.fn()}>Tool details</ChronologyFold>
    <ThreadStatusNotice heading={null} leading={leading} clock={{ elapsedMs: 12000, timestamp: null }} />
    <ThreadStatusNotice heading={null} leading={leading} clock={{ elapsedMs: null, timestamp: { kind: 'finished', atMs: 1000 } }} />
    <ThreadStatusNotice heading={null} leading={leading} clock={{ elapsedMs: null, timestamp: null }} details={['1 background task', 'Compacting']} />
    <ThreadStatusNotice heading="Stopping" clock={{ elapsedMs: null, timestamp: null }}><p>Status details</p></ThreadStatusNotice>
  </div>);
  const chronologyLabel = screen.getByText('Tool label').getBoundingClientRect();
  const foldLabel = screen.getByText('Fold label').getBoundingClientRect();
  const statuses = screen.getAllByRole('status', { name: 'Current response status' });
  const [elapsed, timestamp, details, collapsible] = statuses;
  const duration = within(elapsed).getByText(/12s/);
  const time = timestamp.querySelector('time')!;
  expect.soft(duration.textContent).toBe('12s');
  expect.soft(timestamp.textContent).toBe(time.textContent);
  expect.soft(details.textContent).toBe('1 background task·Compacting');
  for (const [status, label] of [[elapsed, duration], [timestamp, time], [details, screen.getByText('1 background task')]]) {
    expect.soft(label.getBoundingClientRect().left).toBe(chronologyLabel.left);
    expect.soft(label.getBoundingClientRect().left - status.getBoundingClientRect().left).toBe(24);
  }
  const trigger = within(collapsible).getByRole('button', { name: 'Stopping' });
  const chevron = trigger.querySelector('svg')!.getBoundingClientRect();
  expect.soft((chevron.left + chevron.right) / 2 - trigger.getBoundingClientRect().left).toBe(8);
  expect(screen.getByText('Stopping').getBoundingClientRect().left).toBe(foldLabel.left);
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

const conversation: Conversation = {
  id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1,
};

function drawerAt(width: number, children: ReactNode, footer: ReactNode) {
  const style = { position: 'relative', inlineSize: '100%', blockSize: 500, '--conversation-span': `${width}px` } as CSSProperties;
  return <div style={style}><Drawer open title="Conversation" onClose={vi.fn()} footer={footer}>{children}</Drawer></div>;
}

function attentionBar() {
  return <CrossSessionAttention onReveal={vi.fn()} sources={[{
    id: 'ask', kind: 'ask', state: 'attention', label: 'Side conversation',
    reason: 'Waiting for input', target: { kind: 'conversation', sessionId: 'side' },
  }]} />;
}

function expectEdges(element: Element, column: Pick<DOMRect, 'left' | 'right'>, label: string) {
  const { left, right } = element.getBoundingClientRect();
  expect.soft(left, `${label} left edge`).toBeCloseTo(column.left, 1);
  expect.soft(right, `${label} right edge`).toBeCloseTo(column.right, 1);
}

it.each([
  { scene: 'wide drawer', width: 1120, viewport: 1280, embedded: false },
  { scene: 'default drawer', width: 594, viewport: 1280, embedded: false },
  { scene: 'narrow drawer', width: 280, viewport: 1280, embedded: false },
  { scene: 'mobile drawer', width: 356, viewport: 356, embedded: false },
  { scene: 'embedded reading', width: 780, viewport: 1280, embedded: true },
])('preserves speaker separation and composer layout in the $scene', async ({ width, viewport, embedded }) => {
  await page.viewport(viewport, 800);
  const text = `${'Review the example, compare the results, and summarize what changed. '.repeat(12).trimEnd()}\nCheck https://example.invalid/${'long-path-segment-'.repeat(20)}`;
  const reply = 'I compared the results and found the expected changes in the transcript. '.repeat(8).trimEnd();
  const thread = <ChatThread canContinue={false} cards={{}} stalled={false} conversation={conversation}
    turns={[
      { id: 'short', author: 'you', text: 'Review this.', atMs: 1 },
      { id: 'long', author: 'human', human: { userId: 'u1', displayName: 'Alex', messageId: 'm1', revision: 1 }, text, atMs: 2 },
      { id: 'reply', author: 'agent', text: reply, atMs: 3 },
    ]} />;
  const footer = <>{attentionBar()}<ChatComposer layout={viewport === 356 ? 'mobile' : 'standard'} onSend={vi.fn()} /></>;
  const embeddedStyle = {
    width, '--document-measure': 'var(--measure-reading)', '--document-start': 'calc((100% - var(--measure-reading)) / 2)',
  } as CSSProperties;
  const { container } = render(embedded
    ? <div style={embeddedStyle}><EmbeddedReadingHost id="chat" label="Conversation" hidden={false} footer={footer}>{thread}</EmbeddedReadingHost></div>
    : drawerAt(width, thread, footer));

  const host = screen.getByRole(embedded ? 'region' : 'complementary', { name: 'Conversation' });
  const hostBounds = host.getBoundingClientRect();
  const transcript = container.querySelector<HTMLElement>('[data-nc-thread]')!;
  const column = transcript.getBoundingClientRect();
  const short = screen.getByText('Review this.').getBoundingClientRect();
  const bubble = screen.getByText(text.replace('\n', ' '));
  const long = bubble.getBoundingClientRect();
  const composer = host.querySelector('[data-nc-composer-surface]')!;
  expect(hostBounds.width).toBe(width);
  expect(bubble.innerText).toBe(text);
  expect(transcript.scrollWidth).toBeLessThanOrEqual(transcript.clientWidth + 1);
  expect(short.width).toBeLessThan(long.width);
  expect(short.right).toBeCloseTo(column.right, 1);
  expect(long.right).toBeCloseTo(column.right, 1);
  expect(screen.getByText('Alex').getBoundingClientRect().right).toBeCloseTo(column.right, 1);
  expect(long.width).toBeCloseTo(column.width * (embedded ? 0.78 : 0.84), 1);
  expectEdges(screen.getByText(reply), column, 'prose');
  const composerInset = viewport === 356 ? 16 : 8;
  const composerHalfWidth = Math.min(320, width / 2 - composerInset);
  const middle = (hostBounds.left + hostBounds.right) / 2;
  expectEdges(composer, { left: middle - composerHalfWidth, right: middle + composerHalfWidth }, 'composer');
  expectEdges(host.querySelector('[data-nc-cross-session-attention]')!, composer.getBoundingClientRect(), 'attention bar');
  if (embedded) {
    expect(column.width).toBe(640);
    expectEdges(composer, column, 'embedded composer');
  }
});

it('shares a centered reading column across the wide drawer before and after message admission', () => {
  const text = 'Review the example and summarize the results. '.repeat(16).trimEnd();
  const reply = 'The example ran successfully and produced the expected results. '.repeat(40).trimEnd();
  const waiting = 'Confirmed queued follow-up.';
  const queued = 'Check the follow-up when ready.';
  const nested = 'The report already reflects this change.';
  const historicalTurn = { id: 'earlier', sessionId: 'chat', turnIndex: 1, epoch: 1, hasForkAnchor: false, supersededByEpoch: null, triggerKind: 'user',
    status: 'completed', startedAtMs: 1000, completedAtMs: 13000 };
  const currentTurn = { ...historicalTurn, id: 'latest', turnIndex: 2, epoch: 2, startedAtMs: 14000, completedAtMs: 48000 };
  const entries: readonly TranscriptEntry[] = [
    { id: 'user', author: 'you', text, atMs: 1000 },
    completed(),
    { id: 'earlier-reply', author: 'agent', text: 'Here is the initial result.', sessionTurnId: historicalTurn.id, atMs: 13000 },
    { id: 'system:epoch-2', author: 'system', label: 'Epoch 2', text: 'Epoch 2', atMs: 14000 },
    { id: 'context', author: 'system', label: 'Memory context loaded', text: 'Loaded project context.', atMs: 14000 },
    { ...completed(), id: 'command', verb: 'Ran', target: 'summarize', atMs: 15000 },
    { ...completed(), id: 'compare', verb: 'Ran', target: 'compare', atMs: 16000 },
    { id: 'reply', author: 'agent', text: reply, atMs: 47000 },
    { id: 'wake', author: 'system', quiet: true, label: SYSTEM_PRESENTATION_LABELS.system_report_edited,
      text: 'The track report was edited (author = "user").', atMs: 48000 },
    { id: 'nested', author: 'agent', text: nested, atMs: 48000 },
  ];
  const footer = <><ChatFooterNotice>Conversation notice</ChatFooterNotice><ChatComposer onSend={vi.fn()} /></>;
  const pending = <PendingQueue
    entries={[{ entry_id: 'waiting-1', rev: 1, text: waiting, queued_at_ms: 48500, state: 'waiting' }]}
    pendingInputCount={0} overflow={0} busy={false}
    sending={[{ id: 'pending', author: 'you', atMs: 49000, text: queued, delivery: 'sending' }]}
    queueDisplayAccounting={{ displayed: [], suppressed: [] }} onDelete={vi.fn()} />;
  const view = (threadMounted: boolean, queuedMessageAdmitted = false) => drawerAt(1120, threadMounted
    ? <ChatThread canContinue={false} cards={{}} stalled={false} conversation={conversation}
        sessionTurns={[historicalTurn, currentTurn]} lastSessionTurn={currentTurn}
        turns={queuedMessageAdmitted
          ? [...entries, { id: 'admitted-waiting', author: 'you', text: waiting, atMs: 48500 }, { id: 'admitted', author: 'you', text: queued, atMs: 49000 }]
          : entries}
        pendingMessages={queuedMessageAdmitted ? undefined : pending} />
    : <><OutgoingMessage speaker="you" text={text} mobile={false} />{pending}</>, footer);
  const { rerender } = render(view(false));
  const drawer = screen.getByRole('complementary', { name: 'Conversation' });
  const drawerBounds = drawer.getBoundingClientRect();
  const middle = (drawerBounds.left + drawerBounds.right) / 2;
  const column = { left: middle - 320, right: middle + 320 };
  const scroll = drawer.querySelector('[data-nc-drawer-scroll]')!;
  const preview = screen.getByText(text).getBoundingClientRect();
  const waitingRight = screen.getByText(waiting).getBoundingClientRect().right;
  const pendingRight = screen.getByText(queued).getBoundingClientRect().right;

  expect(drawerBounds.width).toBe(1120);
  expectEdges(scroll, drawerBounds, 'scroll viewport');
  expectEdges(drawer.querySelector('header')!, drawerBounds, 'header');
  expect.soft(preview.width).toBeCloseTo(640 * 0.84, 1);
  expect.soft(preview.right).toBeCloseTo(column.right, 1);
  expect.soft(waitingRight).toBeCloseTo(column.right, 1);
  expect.soft(pendingRight).toBeCloseTo(column.right, 1);

  rerender(view(true));

  const committed = screen.getByText(text);
  expect(committed.closest('[data-nc-drawer-scroll]')).toBe(scroll);
  expectEdges(committed, preview, 'admitted preview');
  expect.soft(committed.getBoundingClientRect().left).toBeGreaterThan(column.left);
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expectEdges(screen.getByText(reply), column, 'prose');
  expectEdges(screen.getByRole('button', { name: /Searched the web/ }), column, 'single tool call');
  expectEdges(within(screen.getByRole('group', { name: '2 tool calls' })).getByRole('button'), column, 'tool call group');
  expectEdges(screen.getByRole('button', { name: 'Memory context loaded' }), column, 'system disclosure');
  expectEdges(screen.getByRole('separator', { name: 'Epoch 2' }), column, 'divider');
  expectEdges(screen.getByRole('alert'), column, 'footer notice');
  expectEdges(drawer.querySelector('[data-nc-composer-surface]')!, column, 'composer');
  expectEdges(screen.getByRole('region', { name: 'Queued messages' }), column, 'pending queue');
  expect.soft(screen.getByText(waiting).getBoundingClientRect().right).toBeCloseTo(waitingRight, 1);
  expect.soft(screen.getByText(queued).getBoundingClientRect().right).toBeCloseTo(pendingRight, 1);
  for (const kind of ['Current', 'Historical']) {
    const status = screen.getByRole('status', { name: `${kind} response status` });
    expectEdges(status, column, `${kind} status`);
    expect.soft(status.querySelector('[data-nc-meta-duration]')!.getBoundingClientRect().left).toBeCloseTo(column.left, 1);
    expect(status.querySelector('time')?.checkVisibility()).toBe(true);
  }

  const quietSync = screen.getByRole('button', { name: /You edited the report/ });
  const quietReply = screen.getByText(nested);
  expectEdges(quietSync, column, 'collapsed Quiet Sync');
  expect(quietReply.checkVisibility()).toBe(false);
  fireEvent.click(quietSync);
  expectEdges(quietSync, column, 'expanded Quiet Sync');
  expect(quietReply.checkVisibility()).toBe(true);
  const quietBody = quietReply.closest('[data-nc-quiet-sync-body]')!;
  expectEdges(quietReply, quietBody.getBoundingClientRect(), 'nested Quiet Sync prose');
  expect(quietReply.getBoundingClientRect().right).toBeCloseTo(column.right, 1);

  rerender(view(true, true));

  expect.soft(screen.getByText(waiting).getBoundingClientRect().right).toBeCloseTo(waitingRight, 1);
  expect.soft(screen.getByText(queued).getBoundingClientRect().right).toBeCloseTo(pendingRight, 1);
});
