import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { page } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';
import '../../../styles/entry.css';
import { trackReportLinkUrl } from '../../../../../core/domain/report.ts';
import { ReportDocument } from './public.tsx';

afterEach(async () => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
  document.getSelection()?.removeAllRanges();
  await page.viewport(1280, 800);
});

it('opens Track links, Flow anchors, and conversation links', async () => {
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', blocks: null, body: [
    '[Canonical](perga://track/project#section)',
    '[Track overview](perga://track/overview)',
    '[Flow node](perga://track/project#flow:review-2)',
    '[Local Flow node](perga://report/flow:review-3)',
    '[Conversation](perga://session/ses_review)',
  ].join(' · ') };
  const onOpenLink = vi.fn();
  const onOpenSessionLink = vi.fn();
  render(<ReportDocument report={report} trackId="home" empty={null} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink} />);

  for (const label of ['Canonical', 'Track overview', 'Flow node', 'Local Flow node', 'Conversation']) {
    await userEvent.click(screen.getByRole('button', { name: label }));
  }
  expect(onOpenLink.mock.calls).toEqual([
    [{ trackId: 'project', blockId: 'section' }],
    [{ trackId: 'overview', blockId: null }],
    [{ trackId: 'project', blockId: 'flow:review-2' }],
    [{ trackId: 'home', blockId: 'flow:review-3' }],
  ]);
  expect(onOpenSessionLink).toHaveBeenCalledExactlyOnceWith({ sessionId: 'ses_review' });
  expect(screen.getByRole('button', { name: 'Conversation' }).getAttribute('data-nc-ref-kind')).toBe('session');
});

it.each(['text', 'inline code'] as const)('opens bare minted IDs in %s', async mode => {
  const trackId = `trk_${'a'.repeat(32)}`;
  const sessionId = `ses_${'7'.repeat(32)}`;
  const inline = (id: string) => mode === 'text' ? id : '`' + id + '`';
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', blocks: null, body: `See ${inline(trackId)} and ${inline(sessionId)}.` };
  const onOpenLink = vi.fn();
  const onOpenSessionLink = vi.fn();
  render(<ReportDocument report={report} empty={null} onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink} />);

  const track = screen.getByRole('button', { name: trackId });
  const session = screen.getByRole('button', { name: sessionId });
  expect(track.querySelector('code')?.textContent).toBe(mode === 'inline code' ? trackId : undefined);
  expect(session.querySelector('code')?.textContent).toBe(mode === 'inline code' ? sessionId : undefined);
  await userEvent.click(track);
  await userEvent.click(session);
  expect(onOpenLink).toHaveBeenCalledExactlyOnceWith({ trackId, blockId: null });
  expect(onOpenSessionLink).toHaveBeenCalledExactlyOnceWith({ sessionId });
});

it('previews a Chinese inline-code file through the existing report file resource', async () => {
  const path = '_local/2026-11-17/交付-productlist-pl_tianji1116.md';
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '`tasks/green_shared/deliverables/productlist_pl_tianji1116/`，交付 md `' + path + '`，飞书 delivery 已发。', blocks: null };
  render(<ReportDocument report={report} fileRoot="/repo" empty={null} linkPreview={{ trackId: 't', report,
    files: {
      readFile: (requested) => requested === path
        ? Promise.resolve({ path, text: '# 中文交付内容', size: 20, truncated: false })
        : Promise.reject(new Error('Unexpected file path')),
      rawUrl: (value) => value,
    },
  }} />);
  expect(screen.queryByRole('button', { name: 'tasks/green_shared/deliverables/productlist_pl_tianji1116/' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: path }));
  expect(await screen.findByRole('heading', { name: '中文交付内容' })).toBeTruthy();
});

it.each([
  ['[Own repository](https://github.com/second/project/issues/1)\n\nissue #2', 'https://github.com/second/project/issues/2'],
  ['issue #2', null],
  ['[One](https://github.com/second/project/issues/1) [Two](https://github.com/third/project/issues/1)\n\nissue #2', null],
])('scopes independent file preview references to their own source: %s', async (markdown, expected) => {
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '[Parent](https://github.com/first/project/issues/1)\n\n[Readme](./README.md)', blocks: null };
  render(<ReportDocument report={report} fileRoot="/repo" empty={null} linkPreview={{ trackId: 't', report,
    files: { readFile: (path) => Promise.resolve({ path, text: markdown, size: markdown.length, truncated: false }), rawUrl: (path) => path },
  }} />);
  await page.getByRole('button', { name: 'Readme', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Preview: Readme' });
  await expect.element(preview.getByText('issue #2', { exact: true })).toBeVisible();
  const issue = preview.getByRole('button', { name: 'issue #2', exact: true });
  if (expected === null) {
    await expect.element(issue).not.toBeInTheDocument();
  } else {
    await issue.click();
    await expect.element(page.getByRole('dialog', { name: 'Preview: issue #2' })
      .getByRole('link', { name: 'Open in new tab ↗' })).toHaveAttribute('href', expected);
  }
});

it('retains the owning report repository in a same-report block preview', async () => {
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'context', kind: 'prose' as const, payload: { markdown: `[Parent](https://github.com/first/project/issues/1) [Details](${trackReportLinkUrl('t')}#details)` } },
    { id: 'details', kind: 'prose' as const, payload: { markdown: 'issue #2' } },
  ] };
  render(<ReportDocument report={report} empty={null} linkPreview={{ trackId: 't', report, files: { readFile: () => Promise.reject(new Error('No file requested')), rawUrl: (path) => path } }} />);
  await userEvent.click(screen.getByRole('button', { name: 'Details' }));
  const preview = screen.getByRole('dialog', { name: 'Preview: Details' });
  await waitFor(() => { expect(within(preview).getByRole('button', { name: 'issue #2' })).toBeTruthy(); });
});

it.each(['light', 'dark'] as const)('keeps prose file and report references borderless in Editorial Silk (%s)', async (theme) => {
  await page.viewport(1280, 800);
  document.documentElement.dataset.theme = theme;
  const onOpenFileLink = vi.fn();
  const onOpenLink = vi.fn();
  const longPath = 'fe/web/src/features/report/document/content.tsx';
  const barePath = 'src/app/index.ts';
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: '',
    blocks: [
      {
        id: 'b_main',
        kind: 'prose' as const,
        payload: {
          markdown: [
            `当前工作区基于 \`30bf75ea\`。\`${longPath}\` 的`,
            '[文件渲染逻辑](fe/web/src/features/report/document/content.tsx)、',
            `${barePath} 与 `,
            '[核心章节](perga://report/b_target) 共用 `document.module.css` 和 ',
            '[官网](https://example.com) 的正文链接样式。',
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

  const { container } = render(
    <ReportDocument
      report={report}
      empty={null}
      fileRoot="/repo"
      onOpenFileLink={onOpenFileLink}
      onOpenLink={onOpenLink}
      linkPreview={{
        trackId: 't',
        report,
        files: {
          readFile: () => Promise.reject(new Error('No preview read expected')),
          rawUrl: (value) => value,
        },
      }}
    />,
  );

  const paragraph = container.querySelector('p')!;
  const paragraphStyle = getComputedStyle(paragraph);
  const plainCode = screen.getByText('document.module.css');
  const plainCodeStyle = getComputedStyle(plainCode);
  const webBtn = screen.getByRole('button', { name: '官网' });
  const webStyle = getComputedStyle(webBtn);

  // 1. Inline-code file reference: transparent borderless outer button + lightweight InlineCode surface in accent color.
  const codeFileBtn = screen.getByRole('button', { name: longPath });
  const codeFileBtnStyle = getComputedStyle(codeFileBtn);
  const linkedCode = codeFileBtn.querySelector('code')!;
  const linkedCodeStyle = getComputedStyle(linkedCode);
  expect(codeFileBtn.getAttribute('data-nc-ref-kind')).toBe('file');
  expect(codeFileBtnStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(codeFileBtnStyle.borderTopWidth).toBe('0px');
  expect(codeFileBtnStyle.paddingTop).toBe('0px');
  expect(codeFileBtnStyle.paddingLeft).toBe('0px');
  expect(codeFileBtnStyle.textDecorationLine).toBe('underline');
  expect(codeFileBtnStyle.color).toBe(webStyle.color);
  expect(linkedCodeStyle.fontFamily).toBe(plainCodeStyle.fontFamily);
  expect(linkedCodeStyle.fontSize).toBe(plainCodeStyle.fontSize);
  expect(plainCodeStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(linkedCodeStyle.backgroundColor).toBe(plainCodeStyle.backgroundColor);
  expect(linkedCodeStyle.borderTopWidth).toBe('0px');
  expect(linkedCodeStyle.color).toBe(webStyle.color);
  expect(linkedCodeStyle.color).not.toBe(plainCodeStyle.color);
  expect(Math.abs(linkedCode.getBoundingClientRect().height - plainCode.getBoundingClientRect().height)).toBeLessThanOrEqual(1);

  // 2. Descriptive and bare prose file links: inherit serif prose typography, borderless and transparent.
  for (const name of ['文件渲染逻辑', barePath]) {
    const proseFileBtn = screen.getByRole('button', { name });
    const proseFileStyle = getComputedStyle(proseFileBtn);
    expect(proseFileBtn.getAttribute('data-nc-ref-kind')).toBe('file');
    expect(proseFileStyle.fontFamily).toBe(paragraphStyle.fontFamily);
    expect(proseFileStyle.fontSize).toBe(paragraphStyle.fontSize);
    expect(proseFileStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(proseFileStyle.borderTopWidth).toBe('0px');
    expect(proseFileStyle.paddingLeft).toBe('0px');
    expect(proseFileStyle.color).toBe(webStyle.color);
    expect(proseFileStyle.textDecorationLine).toBe('underline');
  }

  // 3. Report shorthand link: borderless and transparent without accent-soft block fill.
  const reportBtn = screen.getByRole('button', { name: '核心章节' });
  const reportStyle = getComputedStyle(reportBtn);
  expect(reportBtn.getAttribute('data-nc-ref-kind')).toBe('report');
  expect(reportStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(reportStyle.borderTopWidth).toBe('0px');
  expect(reportStyle.paddingLeft).toBe('0px');
  expect(reportStyle.color).toBe(webStyle.color);
  expect(reportStyle.textDecorationLine).toBe('underline');

  // 4. Long path stays inside the paragraph width and navigation remains intact.
  expect(codeFileBtn.getBoundingClientRect().right).toBeLessThanOrEqual(paragraph.getBoundingClientRect().right + 1);
  await userEvent.click(codeFileBtn);
  expect(onOpenFileLink).toHaveBeenCalledWith({ path: longPath });
  await userEvent.click(reportBtn);
  expect(onOpenLink).toHaveBeenCalledWith({ trackId: 't', blockId: 'b_target' });
});

it('wraps long inline-code file paths within a narrow mobile reading column', async () => {
  await page.viewport(390, 844);
  const longPath = 'fe/web/src/features/report/document/extremely-nested/content.tsx';
  const report = {
    pinnedMarkdown: '', pinnedRev: 0,
    summary: '',
    body: `当前工作区基于 \`30bf75ea\`。\`${longPath}\` 的引用在窄屏下应随正文自然换行。`,
    blocks: null,
  };
  const { container } = render(
    <ReportDocument
      report={report}
      empty={null}
      fileRoot="/repo"
      onOpenFileLink={vi.fn()}
    />,
  );

  const paragraph = container.querySelector('p')!;
  const codeFileBtn = screen.getByRole('button', { name: longPath });
  const linkedCode = codeFileBtn.querySelector('code')!;
  expect(codeFileBtn.getBoundingClientRect().right).toBeLessThanOrEqual(paragraph.getBoundingClientRect().right + 1);
  expect(linkedCode.getClientRects().length).toBeGreaterThan(1);
});
