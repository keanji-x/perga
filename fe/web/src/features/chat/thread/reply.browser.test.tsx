import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import '../../../styles/entry.css';
import type { Conversation, ConversationTurn } from '../../../../../core/domain/conversation.ts';
import { Drawer } from '../../../ui/drawer/public.tsx';
import { Reply } from './reply.tsx';
import { ChatThread } from './public.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('loads a local screenshot in streamed and stored replies and fits a narrow conversation', async () => {
  const screenshot = URL.createObjectURL(new Blob([
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">'
    + '<rect width="1200" height="800" fill="#eef2f6"/>'
    + '<rect width="1200" height="70" fill="#25344b"/>'
    + '<text x="60" y="160" font-size="40">Screenshot preview</text></svg>',
  ], { type: 'image/svg+xml' }));
  try {
    const conversation: Conversation = { provider: 'codex' as const, id: 'c1', trackId: 'w1', title: 'Planner', kind: 'codex', state: 'running', updatedAt: 0 };
    const imageFiles = { root: '/work/track', files: { rawUrl: () => screenshot } };
    const reply = (id: string, text: string): ConversationTurn => ({ id, author: 'agent', text, atMs: 1 });
    const props = { conversation, imageFiles, canContinue: false, cards: {}, stalled: false };
    const { container, rerender } = render(<div style={{ inlineSize: 320 }}>
      <ChatThread {...props} turns={[reply('live', 'Here is the screenshot.')]} />
    </div>);
    const text = 'Here is the screenshot.\n\n![Screenshot](/work/track/screenshots/page.svg)';
    rerender(<div style={{ inlineSize: 320 }}>
      <ChatThread {...props} turns={[reply('live', text)]} />
    </div>);
    await waitFor(() => expect(container.querySelector<HTMLImageElement>('img')?.naturalWidth).toBe(1200));
    const image = screen.getByRole('img', { name: 'Screenshot' });
    expect(image.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(image.getBoundingClientRect().width).toBeLessThanOrEqual(320);
    expect(container.firstElementChild?.scrollWidth).toBeLessThanOrEqual(320);
    rerender(<div style={{ inlineSize: 320 }}>
      <ChatThread {...props} turns={[reply('stored', text)]} />
    </div>);
    await waitFor(() => expect(container.querySelector<HTMLImageElement>('img')?.naturalWidth).toBe(1200));
  } finally {
    URL.revokeObjectURL(screenshot);
  }
});

it('highlights and copies fenced code through the real chat renderer', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const { container } = render(<Reply text={'```rust\nfn main() {}\n```'} imageFiles={null} />);
  await waitFor(() => {
    expect(container.querySelector('[data-nc-code-language="rust"] pre code')?.textContent).toBe('fn main() {}');
  });
  await page.getByRole('button', { name: 'Copy code' }).click();
  expect(write).toHaveBeenCalledExactlyOnceWith('fn main() {}');
});

it('copies individual tables from the latest agent reply as rows and columns', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const conversation: Conversation = { provider: 'codex', id: 'c1', trackId: 'w1', title: 'Planner', kind: 'codex', state: 'running', updatedAt: 0 };
  const markdown = [
    'Inventory:',
    '',
    '| Item | Status | Notes |',
    '| --- | --- | --- |',
    '| **Pear** | [Ready](/status) | `a\\|b` |',
    '| Plum | | |',
    '| Unripe |',
    '',
    '| Region | Count |',
    '| --- | --- |',
    '| East | 2 |',
  ].join('\n');
  function thread(text: string) {
    return <div style={{ inlineSize: 240 }}>
      <ChatThread canContinue={false} cards={{}} stalled={false} conversation={conversation}
        turns={[{ id: 'live', author: 'agent', text, atMs: 1 }]} />
    </div>;
  }
  const { rerender } = render(thread(markdown));
  const copyButtons = page.getByRole('button', { name: 'Copy table', exact: true });
  expect(screen.getAllByRole('button', { name: 'Copy table' })).toHaveLength(2);
  await copyButtons.nth(0).click();
  expect(await screen.findByText('Copied', { exact: true })).toBeTruthy();

  rerender(thread(markdown.replace('East | 2', 'East | 25')));
  screen.getAllByRole('button', { name: 'Copy table' })[1].focus();
  await userEvent.keyboard('{Enter}');
  expect(write.mock.calls).toEqual([
    ['Item\tStatus\tNotes\nPear\tReady\ta|b\nPlum\t\t\nUnripe'],
    ['Region\tCount\nEast\t25'],
  ]);
});

it('shows a retryable failure when the browser blocks table copy', async () => {
  vi.spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValueOnce(new DOMException('Clipboard denied', 'NotAllowedError'))
    .mockResolvedValueOnce(undefined);
  render(<Reply imageFiles={null} text={'| Item |\n| --- |\n| Pear |'} />);
  const button = page.getByRole('button', { name: 'Copy table' });
  await button.click();
  expect(await screen.findByText('Copy failed', { exact: true })).toBeTruthy();
  await button.click();
  expect(await screen.findByText('Copied', { exact: true })).toBeTruthy();
});

it('preserves readable heading typography and block spacing at every reply level', () => {
  const { container } = render(<Reply imageFiles={null} text={'# First\n\ntext\n\n## Second\n\n### Third\n\n#### Fourth'} />);
  const headings = [...container.querySelectorAll<HTMLElement>('h3, h4, h5, h6')];
  for (const [index, heading] of headings.entries()) {
    const painted = getComputedStyle(heading);
    const probe = document.createElement('span');
    const role = ['chapter', 'subheading', 'prose-compact', 'prose-compact'][index];
    probe.style.font = `var(--type-${role})`;
    document.body.append(probe);
    expect(painted.fontSize).toBe(getComputedStyle(probe).fontSize);
    expect(painted.lineHeight).toBe(getComputedStyle(probe).lineHeight);
    probe.remove();
    expect(Number.parseFloat(painted.lineHeight)).toBeGreaterThan(Number.parseFloat(painted.fontSize));
    expect(Number.parseFloat(painted.marginBlockStart)).toBe(index === 0 ? 0 : 16);
    expect(Number.parseFloat(painted.marginBlockEnd)).toBe(index === headings.length - 1 ? 0 : 8);
  }
});

it('keeps content-sized table columns readable inside their own narrow scroller', () => {
  const { container } = render(<div style={{ inlineSize: 240, overflowWrap: 'anywhere' }}><Reply imageFiles={null}
    text={'| ID | Medium label | Very long descriptive header | Extra |\n| - | - | - | - |\n| 1 | words | **long body value with spaces** | longunbrokentextvalue |'} /></div>);
  const table = container.querySelector('table')!;
  const wrap = table.parentElement!;
  const copy = screen.getByRole('button', { name: 'Copy table' });
  const copyRight = copy.getBoundingClientRect().right;
  const widths = [...table.querySelectorAll('th')].map(cell => cell.getBoundingClientRect().width);
  expect(widths[0]).toBeGreaterThanOrEqual(60);
  expect(widths[1]).toBeGreaterThanOrEqual(80);
  expect(widths[2]).toBeGreaterThanOrEqual(120);
  expect(widths[3]).toBeGreaterThanOrEqual(120);
  expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth);
  wrap.scrollLeft = 50;
  expect(wrap.scrollLeft).toBe(50);
  expect(copy.getBoundingClientRect().right).toBe(copyRight);
  expect(copyRight).toBeLessThanOrEqual(container.firstElementChild!.getBoundingClientRect().right);
  expect(container.firstElementChild!.scrollWidth).toBeLessThanOrEqual(240);
});

it('aligns Markdown tables with surrounding reply prose on both inline edges while keeping inter-column padding', () => {
  const conversation: Conversation = { provider: 'codex' as const, id: 'c1', trackId: 'w1', title: 'Planner', kind: 'codex', state: 'idle', updatedAt: 0 };
  const prose = 'A long introductory paragraph that wraps across the full width of the conversation container so its inline-start and inline-end edges establish the reading measure. '.repeat(3).trim();
  const markdown = [
    '## Section summary',
    prose,
    ['| Index | Topic | Action |', '| :--- | :--- | ---: |', '| #1 | Area creation flow | Navigate to new area |'].join('\n'),
  ].join('\n\n');
  render(
    <div style={{ inlineSize: 780 }}>
      <ChatThread
        canContinue={false}
        cards={{}}
        stalled={false}
        conversation={conversation}
        turns={[{ id: 'reply-1', author: 'agent', text: markdown, atMs: 1 }]}
      />
    </div>,
  );

  const heading = screen.getByRole('heading', { level: 4, name: 'Section summary' });
  const paragraph = screen.getByText(prose);
  const table = screen.getByRole('table');
  const [firstHeader, middleHeader, lastHeader] = screen.getAllByRole('columnheader');
  const [firstCell, middleCell, lastCell] = screen.getAllByRole('cell');

  const headingBox = heading.getBoundingClientRect();
  const paragraphBox = paragraph.getBoundingClientRect();
  const tableBox = table.getBoundingClientRect();
  const firstHeaderBox = firstHeader.getBoundingClientRect();
  const firstCellBox = firstCell.getBoundingClientRect();
  const lastHeaderBox = lastHeader.getBoundingClientRect();
  const lastCellBox = lastCell.getBoundingClientRect();

  expect(paragraphBox.width).toBe(Number.parseFloat(getComputedStyle(paragraph).getPropertyValue('--measure-reading')));
  expect(Math.abs(paragraphBox.left - headingBox.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(tableBox.left - paragraphBox.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(tableBox.right - paragraphBox.right)).toBeLessThanOrEqual(1);
  expect(getComputedStyle(table).borderBlockStartWidth).toBe('1px');
  expect(getComputedStyle(table).borderBlockEndWidth).toBe('1px');
  expect(getComputedStyle(firstHeader).borderBlockEndWidth).toBe('1px');
  expect(getComputedStyle(firstCell).borderBlockEndWidth).toBe('0px');

  // Outer column edges sit flush with the prose and row rules; inner column edges keep their spacing.
  expect(getComputedStyle(firstHeader).paddingInlineStart).toBe('0px');
  expect(getComputedStyle(firstCell).paddingInlineStart).toBe('0px');
  expect(getComputedStyle(lastHeader).paddingInlineEnd).toBe('0px');
  expect(getComputedStyle(lastCell).paddingInlineEnd).toBe('0px');
  expect(Number.parseFloat(getComputedStyle(firstCell).paddingInlineEnd)).toBeGreaterThan(0);
  expect(Number.parseFloat(getComputedStyle(middleHeader).paddingInlineStart)).toBeGreaterThan(0);
  expect(Number.parseFloat(getComputedStyle(middleCell).paddingInlineStart)).toBeGreaterThan(0);
  expect(Number.parseFloat(getComputedStyle(lastCell).paddingInlineStart)).toBeGreaterThan(0);

  expect(Math.abs(firstHeaderBox.left - paragraphBox.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(firstCellBox.left - paragraphBox.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(lastHeaderBox.right - paragraphBox.right)).toBeLessThanOrEqual(1);
  expect(Math.abs(lastCellBox.right - paragraphBox.right)).toBeLessThanOrEqual(1);
});

it('opens a reply image in the Lightbox on click, dismisses only the Lightbox on Escape inside a Drawer, and leaves linked images as links', async () => {
  const screenshot = URL.createObjectURL(new Blob([
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">'
    + '<rect width="1200" height="800" fill="#eef2f6"/>'
    + '<text x="60" y="160" font-size="40">Architecture diagram</text></svg>',
  ], { type: 'image/svg+xml' }));
  const onCloseDrawer = vi.fn();
  try {
    const imageFiles = { root: '/work/track', files: { rawUrl: () => screenshot } };
    render(
      <Drawer open title="Planner" onClose={onCloseDrawer}>
        <Reply
          text={'![Architecture diagram](/work/track/diagram.svg)\n\n![](/work/track/unnamed.svg)\n\n[![Linked badge](/work/track/diagram.svg)](https://example.com/docs)'}
          imageFiles={imageFiles}
        />
      </Drawer>,
    );

    const linked = screen.getByRole('link', { name: 'Linked badge' });
    expect(linked.getAttribute('href')).toBe('https://example.com/docs');
    expect(linked.querySelector('button')).toBeNull();
    expect(document.querySelector('dialog')).toBeNull();

    const unnamedTrigger = screen.getByRole('button', { name: 'Open Thumbnail' });
    expect(unnamedTrigger.getAttribute('aria-haspopup')).toBe('dialog');

    const trigger = screen.getByRole('button', { name: 'Architecture diagram' });
    expect(trigger.getAttribute('aria-label')).toBeNull();
    expect(trigger.getAttribute('role')).toBeNull();
    expect(trigger.getAttribute('tabindex')).toBeNull();
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: 'Architecture diagram' });
    expect(within(dialog).getByRole('img', { name: 'Architecture diagram' }).getAttribute('src')).toBe(screenshot);
    expect(within(dialog).getByRole('button', { name: 'Zoom' }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.keyDown(document, { key: 'Escape', bubbles: true, cancelable: true });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Architecture diagram' })).toBeNull());
    expect(onCloseDrawer).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  } finally {
    URL.revokeObjectURL(screenshot);
  }
});

it('opens user message attachments in the Lightbox gallery, preserves unclipped button focus geometry, and navigates across images', async () => {
  const firstUrl = URL.createObjectURL(new Blob([
    '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#dbeafe"/></svg>',
  ], { type: 'image/svg+xml' }));
  const secondUrl = URL.createObjectURL(new Blob([
    '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#dcfce7"/></svg>',
  ], { type: 'image/svg+xml' }));
  try {
    const conversation: Conversation = {
      provider: 'codex' as const, id: 'c1', trackId: 'w1', title: 'Planner', kind: 'codex', state: 'idle', updatedAt: 0,
    };
    render(
      <ChatThread
        canContinue={false}
        cards={{}}
        stalled={false}
        conversation={conversation}
        turns={[{
          id: 'u1',
          author: 'you',
          text: 'Compare these two captures',
          atMs: 1,
          attachments: [
            { id: 'att-1', url: firstUrl, contentType: 'image/svg+xml', size: 100 },
            { id: 'att-2', url: secondUrl, contentType: 'image/svg+xml', size: 100 },
          ],
        }]}
      />,
    );

    expect(document.querySelector('dialog')).toBeNull();
    const secondTrigger = screen.getByRole('button', { name: 'Image 2 of 2' });
    expect(getComputedStyle(secondTrigger.parentElement!).overflow).toBe('visible');
    expect(getComputedStyle(secondTrigger).overflow).toBe('hidden');
    expect(getComputedStyle(secondTrigger).borderRadius).toBe('6px');
    secondTrigger.focus();
    fireEvent.click(secondTrigger);

    const dialog = await screen.findByRole('dialog', { name: 'Media viewer' });
    expect(within(dialog).getByText('2 / 2')).toBeTruthy();
    expect(dialog.querySelector('img:not([aria-hidden="true"])')?.getAttribute('src')).toBe(secondUrl);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Previous' }));
    expect(within(dialog).getByText('1 / 2')).toBeTruthy();
    expect(dialog.querySelector('img:not([aria-hidden="true"])')?.getAttribute('src')).toBe(firstUrl);

    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(within(dialog).getByText('2 / 2')).toBeTruthy();
    expect(dialog.querySelector('img:not([aria-hidden="true"])')?.getAttribute('src')).toBe(secondUrl);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Media viewer' })).toBeNull());
    expect(document.activeElement).toBe(secondTrigger);
  } finally {
    URL.revokeObjectURL(firstUrl);
    URL.revokeObjectURL(secondUrl);
  }
});
