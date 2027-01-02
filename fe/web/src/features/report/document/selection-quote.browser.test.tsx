import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '../../../styles/entry.css';
import type { ReportPergaRef } from '../../../../../core/domain/perga-ref.ts';
import { ReportDocument } from './public.tsx';

afterEach(async () => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  await page.viewport(1280, 800);
});

it('shows a desktop Comment pill for selected report prose and emits a typed report ref', async () => {
  await page.viewport(1280, 800);
  const onQuoteSelection = vi.fn<(ref: ReportPergaRef) => void>();
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: '',
    blocks: [
      {
        id: 'b_thesis',
        kind: 'prose' as const,
        payload: {
          markdown: '# 核心判断\n\n真相源被锁死在一份手动 JSON 里，导致报告与模型容易静默漂移。',
        },
      },
    ],
  };

  render(<ReportDocument report={report} empty={null} onQuoteSelection={onQuoteSelection} />);
  const paragraph = screen.getByText(/真相源被锁死/);
  const textNode = paragraph.firstChild;
  expect(textNode).toBeTruthy();

  const range = document.createRange();
  range.setStart(textNode!, 0);
  range.setEnd(textNode!, 16);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(paragraph);

  const commentButton = await screen.findByRole('button', { name: 'Comment' });
  await userEvent.click(commentButton);

  expect(onQuoteSelection).toHaveBeenCalledTimes(1);
  expect(onQuoteSelection).toHaveBeenCalledWith({
    kind: 'report',
    blockId: 'b_thesis',
    heading: '核心判断',
    quote: '真相源被锁死在一份手动 JSON',
  });
});

it('dismisses the Comment pill on Escape without re-opening on keyup, and resolves the nearest heading in multi-heading blocks', async () => {
  await page.viewport(1280, 800);
  const onQuoteSelection = vi.fn<(ref: ReportPergaRef) => void>();
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: '',
    blocks: [
      {
        id: 'b_multi',
        kind: 'prose' as const,
        payload: {
          markdown: '# 第一章\n\n第一段内容。\n\n## 第二节\n\n这里是第二节的重点论述。',
        },
      },
    ],
  };

  render(<ReportDocument report={report} empty={null} onQuoteSelection={onQuoteSelection} />);
  const paragraph = screen.getByText(/这里是第二节的重点论述/);
  const range = document.createRange();
  range.setStart(paragraph.firstChild!, 0);
  range.setEnd(paragraph.firstChild!, 10);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(paragraph);

  expect(await screen.findByRole('button', { name: 'Comment' })).toBeTruthy();

  // Pressing and releasing Escape dismisses the pill and must not re-open it.
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull();

  // Re-selecting in section 2 emits heading "第二节", not "第一章".
  const range2 = document.createRange();
  range2.setStart(paragraph.firstChild!, 0);
  range2.setEnd(paragraph.firstChild!, 10);
  selection?.removeAllRanges();
  selection?.addRange(range2);
  fireEvent.mouseUp(paragraph);

  await userEvent.click(await screen.findByRole('button', { name: 'Comment' }));
  expect(onQuoteSelection).toHaveBeenCalledWith({
    kind: 'report',
    blockId: 'b_multi',
    heading: '第二节',
    quote: '这里是第二节的重点论',
  });
});

it('stays completely inactive on compact mobile viewports', async () => {
  await page.viewport(390, 844);
  const onQuoteSelection = vi.fn<(ref: ReportPergaRef) => void>();
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: '',
    blocks: [
      {
        id: 'b_mobile',
        kind: 'prose' as const,
        payload: { markdown: '移动端不应弹出划选评论浮层。' },
      },
    ],
  };

  render(<ReportDocument report={report} empty={null} onQuoteSelection={onQuoteSelection} />);
  const paragraph = screen.getByText(/移动端不应弹出/);
  const range = document.createRange();
  range.setStart(paragraph.firstChild!, 0);
  range.setEnd(paragraph.firstChild!, 8);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(paragraph);

  expect(screen.queryByRole('button', { name: 'Comment' })).toBeNull();
});

it('renders distinct typed inline references for report shorthand, files, entities, and web links', async () => {
  const onOpenLink = vi.fn();
  const onOpenFileLink = vi.fn();
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: '',
    blocks: [
      {
        id: 'b_refs',
        kind: 'prose' as const,
        payload: {
          markdown: [
            '参见 [核心章节](perga://report/b_target)、',
            '[`assumptions.json`](assumptions.json#L12-L18)、',
            '[FY27E 毛利率](perga://entity/nvda.gm) 和 ',
            '[官网](https://example.com)。',
          ].join(''),
        },
      },
      {
        id: 'b_target',
        kind: 'prose' as const,
        payload: { markdown: '目标段落。' },
      },
    ],
  };

  render(
    <ReportDocument
      report={report}
      empty={null}
      fileRoot="/repo"
      onOpenLink={onOpenLink}
      onOpenFileLink={onOpenFileLink}
      linkPreview={{
        trackId: 'trk_demo',
        report,
        files: {
          readFile: () => Promise.reject(new Error('No preview read expected')),
          rawUrl: (value) => value,
        },
      }}
    />,
  );

  const reportBtn = screen.getByRole('button', { name: '核心章节' });
  const fileBtn = screen.getByRole('button', { name: 'assumptions.json' });
  const webBtn = screen.getByRole('button', { name: '官网' });
  const entitySpan = screen.getByText('FY27E 毛利率');

  expect(reportBtn.getAttribute('data-nc-ref-kind')).toBe('report');
  expect(fileBtn.getAttribute('data-nc-ref-kind')).toBe('file');
  expect(webBtn.getAttribute('data-nc-ref-kind')).toBe('web');
  expect(entitySpan.getAttribute('data-nc-ref-kind')).toBe('entity');

  // Inline code inside a file link keeps its lightweight InlineCode surface without an outer chip border/fill.
  const nestedCode = fileBtn.querySelector('code');
  expect(nestedCode).toBeTruthy();
  expect(getComputedStyle(fileBtn).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(getComputedStyle(fileBtn).borderTopWidth).toBe('0px');
  expect(getComputedStyle(nestedCode!).backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(getComputedStyle(nestedCode!).color).toBe(getComputedStyle(fileBtn).color);

  await userEvent.click(reportBtn);
  expect(onOpenLink).toHaveBeenCalledWith({ trackId: 'trk_demo', blockId: 'b_target' });

  await userEvent.click(fileBtn);
  expect(onOpenFileLink).toHaveBeenCalledWith({ path: 'assumptions.json', line: 12, endLine: 18 });
});
