import './entry.css';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { ReportDocument } from '../features/report/document/public.tsx';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty('font-size');
});

it.each(['light', 'dark'])('retains serif heading hierarchy and independent action states in %s', async theme => {
  await page.viewport(1280, 800);
  document.documentElement.dataset.theme = theme;
  const view = render(<>
    <ReportDocument report={{ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '# 主章节\n\n正文内容。\n\n## 次章节\n\n更多内容。\n\n> 引文和 `inline code`。', blocks: null }} empty={<></>} />
    <button data-nc-action="destructive">Delete</button>
    <button data-nc-action="secondary" disabled>Disabled</button>
  </>);
  const first = view.container.querySelector<HTMLElement>('[data-nc-report] h2')!;
  const second = view.container.querySelector<HTMLElement>('[data-nc-report] h3')!;
  const paragraph = view.container.querySelector<HTMLElement>('[data-nc-report] p')!;
  const quote = view.container.querySelector<HTMLElement>('[data-nc-report] blockquote')!;
  const code = view.container.querySelector<HTMLElement>('[data-nc-report] blockquote code')!;
  expect(getComputedStyle(first).fontSize).toBe('20px');
  expect(getComputedStyle(first).fontWeight).toBe('500');
  expect(getComputedStyle(second).fontSize).toBe('18px');
  expect(getComputedStyle(second).fontWeight).toBe('500');
  expect(getComputedStyle(second).fontFamily).toBe(getComputedStyle(paragraph).fontFamily);
  expect(getComputedStyle(paragraph).fontSize).toBe('15.5px');
  expect(getComputedStyle(paragraph).lineHeight).toBe('28.52px');
  expect(getComputedStyle(quote).borderInlineStartStyle).toBe('solid');
  expect(getComputedStyle(code).borderWidth).toBe('0px');
  expect(Number.parseFloat(getComputedStyle(code).paddingInlineStart)).toBeGreaterThan(0);
  const disabled = view.getByRole('button', { name: 'Disabled' });
  const destructive = view.getByRole('button', { name: 'Delete' });
  expect(getComputedStyle(disabled).color).not.toBe(getComputedStyle(destructive).color);
  expect(getComputedStyle(disabled).color).not.toBe(getComputedStyle(paragraph).color);
});
