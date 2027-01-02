import '../../styles/entry.css';
import { cleanup, waitFor } from '@testing-library/react';
import { page } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';

import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { renderPage } from '../../features/track/page/test-fixtures.tsx';
import { ReportDocument } from '../../features/report/document/public.tsx';
import { WorkspaceFileOverlay } from '../../features/files/viewer/public.tsx';
import { WorkspaceMarkdownDocument } from './use-track-file-viewer.tsx';
import shell from '../shell/shell.module.css';

const markdown = '# Findings\n\n报告正文保持稳定的行长。窗口变窄时自动重排，打开文件时继续使用相同的阅读宽度。';
const files: WorkspaceFilePort = {
  readFile: () => Promise.resolve({ path: 'report.md', size: markdown.length, text: markdown, truncated: false }),
  rawUrl: () => '/raw',
};

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty('font-size');
});

function renderReport(file = false, wide = false) {
  const view = renderPage({
    report: <ReportDocument report={{ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: markdown, blocks: null }} empty={<></>} />,
    fileViewer: file ? { label: 'report.md', fullPath: '/repo/report.md', onClose: vi.fn(),
      render: hasBackFocus => <WorkspaceFileOverlay path="report.md" files={files} wide={wide}
        renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />}
        onClose={vi.fn()} hasBackFocus={hasBackFocus} /> } : undefined,
  });
  // Use the shell's production container and panel sizing, including its cqi scope.
  view.container.className = shell.main;
  return view;
}

function prose(file = false) {
  return file
    ? document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay] [data-nc-report] p')!
    : document.querySelector<HTMLElement>('[data-nc-report] p')!;
}

it.each([320, 768, 1000, 1440, 1920])('keeps Report and Markdown reading widths equal at %ipx', async width => {
  await page.viewport(width, 900);
  const view = renderReport();
  const expected = prose().getBoundingClientRect();
  expect(expected.width).toBeLessThanOrEqual(720);
  expect(expected.width).toBeGreaterThan(200);
  view.unmount();
  for (const wide of [false, true]) {
    const fileView = renderReport(true, wide);
    await waitFor(() => { expect(prose(true)).not.toBeNull(); });
    const actual = prose(true).getBoundingClientRect();
    expect(actual.width).toBeCloseTo(expected.width, 0);
    expect(actual.left).toBeCloseTo(expected.left, 0);
    const fileName = document.querySelector('header [title="/repo/report.md"]');
    expect(fileName?.textContent).toBe('report.md');
    const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
    expect(layer.scrollWidth).toBeLessThanOrEqual(layer.clientWidth);
    fileView.unmount();
  }
});

it('preserves a bounded reading column on a tablet', async () => {
  await page.viewport(900, 900);
  renderReport();
  expect(prose().getBoundingClientRect().width).toBeCloseTo(720, 0);
});

it('scales the reading ceiling with the root font size without overflowing the container', async () => {
  await page.viewport(1920, 900);
  document.documentElement.style.fontSize = '20px';
  renderReport();
  const paragraph = prose();
  expect(paragraph.getBoundingClientRect().width).toBeCloseTo(900, 0);
  expect(Number.parseFloat(getComputedStyle(paragraph).fontSize)).toBe(20);
  const heading = document.querySelector<HTMLElement>('[data-nc-report] h2')!;
  expect(Number.parseFloat(getComputedStyle(heading).fontSize)).toBe(25);
  expect(paragraph.getBoundingClientRect().right).toBeLessThanOrEqual(paragraph.closest('[data-nc-report]')!.getBoundingClientRect().right);
});

// Widgets share the reading column with prose.
it.each([390, 900, 1440, 1920])('aligns a mixed prose/widget report on both edges at %ipx', async width => {
  await page.viewport(width, 1000);
  const view = renderPage({ report: <ReportDocument report={{ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'before-view', kind: 'prose', payload: { markdown: 'Before the widget.' } },
    { id: 'mixed-view', kind: 'widget', payload: { use: 'builtin:list', from: 'val:assets' } },
    { id: 'after-view', kind: 'prose', payload: { markdown: 'After the widget.' } },
  ] }} templateViews={{ templateId: 'test', diagnostics: [], widgets: {}, dataRev: 0, computeRev: 0, flowRev: 0, computed: { assets: { items: [{ id: 'assets', title: 'Assets', table: { columns: [{ key: 'total', label: 'Total assets' }], rows: [{ total: '1,200' }] } }] } } }} backlinkCounts={new Map([['mixed-view', 3]])} empty={<></>} /> });
  view.container.className = shell.main;
  await expect.element(page.getByRole('columnheader', { name: 'Total assets' })).toBeVisible();
  const before = document.getElementById('before-view')!.getBoundingClientRect();
  const widget = document.getElementById('mixed-view')!.getBoundingClientRect();
  const after = document.getElementById('after-view')!.getBoundingClientRect();
  expect(widget.left).toBeCloseTo(before.left, 0);
  expect(widget.right).toBeCloseTo(before.right, 0);
  expect(after.left).toBeCloseTo(before.left, 0);
  expect(after.right).toBeCloseTo(before.right, 0);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (width >= 1440) {
    const note = document.querySelector<HTMLElement>('[title="3 reports cite this block"]')!.getBoundingClientRect();
    expect(note.left).toBeGreaterThanOrEqual(widget.right);
    expect(note.top).toBeLessThan(widget.top + 40);
  }
});
