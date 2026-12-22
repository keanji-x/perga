import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import '../../styles/entry.css';
import { TrackRow } from '../../features/track/row/public.tsx';
import { renderPage, track } from '../../features/track/page/test-fixtures.tsx';
import { TrackSelector } from './mobile/track-selector.tsx';
import { AreaLevelTwo } from './mobile/area-level-two.tsx';
import { WorkspaceLevelOne } from './mobile/workspace-level-one.tsx';
import type { Area } from '../../../../core/domain/area.ts';
import { TrackTitle } from '../../features/track/title/public.tsx';

afterEach(cleanup);

const area: Area = {
  id: 'c1', name: 'Product', color: '#5B8DEF', sort: 1, kind: 'user',
  defaultTemplateId: null, defaultCwd: null, createdAt: 0, updatedAt: 0,
};

function decoration(host: HTMLElement, title = 'Alpha'): string {
  const text = Array.from(host.querySelectorAll('span')).find((node) => node.textContent === title && node.childElementCount === 0);
  expect(text).toBeTruthy();
  return getComputedStyle(text!).textDecorationLine;
}

const navigation = {
  backLabel: 'Focus', scrollRef: null, onClosedExpandedChange: () => undefined,
  onOpenMemory: () => undefined, onOpenToday: () => undefined, onOpenAreaMemory: () => undefined,
  onBack: () => undefined, onNewTrack: () => undefined,
  onCreateArea: () => undefined, onEditArea: () => undefined, onOpenSettings: () => undefined,
};

describe('shared Track title in production hosts', () => {
  it('keeps a wrapped rename inside the desktop header when the report is hidden', async () => {
    await page.viewport(1024, 800);
    renderPage({ track: track({ title: 'Frank Trading 周报 '.repeat(28) }), articleMasthead: false });
    const rename = screen.getByRole('button', { name: 'Rename track' });
    const header = rename.closest('header')!;
    const initialHeight = header.getBoundingClientRect().height;
    await userEvent.click(rename);
    const editor = screen.getByRole('textbox', { name: 'Track title' });
    const box = editor.getBoundingClientRect();
    expect(box.height).toBeGreaterThan(initialHeight);
    expect(box.top).toBeGreaterThanOrEqual(header.getBoundingClientRect().top);
    expect(box.bottom).toBeLessThanOrEqual(header.getBoundingClientRect().bottom);
    await userEvent.fill(editor, 'Short');
    expect(editor.getBoundingClientRect().width).toBeCloseTo(box.width, 0);
    expect(header.getBoundingClientRect().height).toBe(initialHeight);
  });

  it.each(['Frank Trading 周报（11 月 23 日至 29 日） 本周策略与下周交易计划', 'A'.repeat(72)])(
    'keeps the full masthead and report in place while editing %s', async (title) => {
      await page.viewport(1280, 800);
      renderPage({ track: track({ title }), report: <div>Report body</div> });
      const rename = screen.getByRole('button', { name: 'Rename track' });
      await document.fonts.ready;
      const body = screen.getByText('Report body');
      const top = body.getBoundingClientRect().top;
      const heading = rename.getBoundingClientRect();
      expect(heading.height).toBeGreaterThan(parseFloat(getComputedStyle(rename).lineHeight) * 2);
      await userEvent.click(rename);
      const editor = screen.getByRole('textbox', { name: 'Track title' });
      expect(editor.scrollWidth).toBeLessThanOrEqual(editor.clientWidth + 1);
      expect(editor.scrollHeight).toBeLessThanOrEqual(editor.clientHeight + 1);
      expect(editor.getBoundingClientRect().width).toBeCloseTo(heading.width, 0);
      expect(body.getBoundingClientRect().top).toBeCloseTo(top, 0);
      await userEvent.fill(editor, 'Short');
      expect(editor.getBoundingClientRect().height).toBeLessThan(heading.height);
      expect(editor.getBoundingClientRect().width).toBeCloseTo(heading.width, 0);
    },
  );

  it.each(['default', 'compact', 'panel', 'rail'] as const)('strikes only closed title text in the %s row and restores it on reopen', (variant) => {
    const closed = track({ closedAt: 5, working: true });
    const view = render(<TrackRow track={closed} {...(variant === 'rail' ? { variant, presentation: { kind: 'entry' as const, depth: 0 as const } } : { variant })} onOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Track Alpha, working, closed' });
    expect(decoration(button)).toBe('line-through');
    expect(getComputedStyle(button).textDecorationLine).toBe('none');
    view.rerender(<TrackRow track={track()} {...(variant === 'rail' ? { variant, presentation: { kind: 'entry' as const, depth: 0 as const } } : { variant })} onOpen={vi.fn()} />);
    expect(decoration(screen.getByRole('button', { name: 'Track Alpha' }))).toBe('none');
  });

  it('keeps the fallback title decorated for a closed unnamed Track', () => {
    render(<TrackTitle track={track({ title: ' ', closedAt: 0 })} />);
    const text = screen.getByText('Untitled track');
    expect(getComputedStyle(text).textDecorationLine).toBe('line-through');
  });

  it('decorates desktop and mobile page headings and leaves the rename draft plain', async () => {
    await page.viewport(1200, 800);
    renderPage({ track: track({ closedAt: 5 }) });
    const rename = screen.getByRole('button', { name: 'Rename track' });
    expect(decoration(rename)).toBe('line-through');
    expect(decoration(document.querySelector('[data-nc-mobile-header]')!)).toBe('line-through');
    await userEvent.click(rename);
    const input = screen.getByRole('textbox', { name: 'Track title' });
    expect((input as HTMLTextAreaElement).value).toBe('Alpha');
    expect(getComputedStyle(input).textDecorationLine).toBe('none');
    await userEvent.keyboard('{Escape}');
    expect(decoration(screen.getByRole('button', { name: 'Rename track' }))).toBe('line-through');
  });

  it('keeps closed title decoration and opens the shared Track page', async () => {
    await page.viewport(414, 896);
    const onOpenTracks = vi.fn();
    const beginEditing = vi.fn();
    render(<TrackSelector track={track({ closedAt: 5 })} onOpenTracks={onOpenTracks}
      controls={{ beginEditing, titleRef: vi.fn() }} />);
    const trigger = screen.getByRole('button', { name: 'Switch track, Alpha' });
    expect(decoration(trigger)).toBe('line-through');
    await userEvent.click(trigger);
    expect(onOpenTracks).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
    trigger.focus();
    await userEvent.keyboard('{F2}');
    expect(beginEditing).toHaveBeenCalledOnce();
  });

  it('uses the same closed title in both mobile navigation lists', async () => {
    await page.viewport(414, 896);
    const closed = track({ closedAt: 5 });
    const onOpenTrack = vi.fn();
    const props = {
      ...navigation, areas: [area], areaId: area.id, currentTrackId: undefined, isUnread: () => false,
      readError: null, readLoading: false, onRetryRead: vi.fn(), tracksByArea: new Map([[area.id, [closed]]]),
      onOpenTrack, onSelectArea: vi.fn(),
    };
    const view = render(<div style={{ height: '100dvh' }}><WorkspaceLevelOne {...props} /></div>);
    const library = within(screen.getByRole('region', { name: 'Library' }));
    await userEvent.click(library.getByRole('button', { name: /Closed tracks/ }));
    const title = library.getByText('Alpha');
    const entry = title.closest('button')!;
    expect(decoration(entry)).toBe('line-through');
    await userEvent.click(entry);
    expect(onOpenTrack).toHaveBeenCalledWith('w1');
    view.unmount();
    render(<div style={{ height: '100dvh' }}><AreaLevelTwo {...props} /></div>);
    expect(decoration(screen.getByRole('button', { name: /^Alpha\b.*\bClosed\b/ }))).toBe('line-through');
  });
});

/* #2248 review: the rename failure's Dismiss sits beside the input; pressing it must not count as leaving the editor. */
describe('a failed inline rename', () => {
  async function failRename(onRenameTrack: (title: string) => Promise<void>) {
    await page.viewport(1280, 720);
    renderPage({ onRenameTrack });
    await userEvent.click(page.getByRole('button', { name: 'Rename track' }));
    const input = page.getByRole('textbox', { name: 'Track title' });
    await userEvent.clear(input);
    await userEvent.type(input, 'Kept draft');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('alert').getByText('The rename is unconfirmed.')).toBeVisible();
    return input;
  }

  it('keeps the draft in the open editor and clears the failure when Dismiss is clicked', async () => {
    const onRenameTrack = vi.fn<(title: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValue(undefined);
    const input = await failRename(onRenameTrack);
    await userEvent.click(page.getByRole('button', { name: /^Dismiss The rename is unconfirmed/ }));
    expect(screen.queryByRole('alert')).toBeNull();
    await expect.element(input).toHaveValue('Kept draft');
    await expect.element(input).toHaveFocus();
    /* The editor is still the reader's: Enter sends the kept draft again. */
    await userEvent.keyboard('{Enter}');
    expect(onRenameTrack.mock.calls.map(([name]) => name)).toEqual(['Kept draft', 'Kept draft']);
  });

  /* #2256 review: Escape from inside the failure cancels the editor exactly as Escape in the input does, and the
     cancelled edit's failure does not come back when the title is opened again. */
  it('cancels the editor on Escape from Dismiss, as Escape in the input does', async () => {
    await failRename(vi.fn<(title: string) => Promise<void>>().mockRejectedValue(new Error('socket hang up')));
    await userEvent.tab();
    await expect.element(page.getByRole('button', { name: /^Dismiss The rename is unconfirmed/ })).toHaveFocus();
    const tooltip = page.getByRole('tooltip', { name: 'Dismiss' });
    await expect.element(tooltip).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('textbox', { name: 'Track title' })).not.toBeInTheDocument();
    await expect.element(tooltip).not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Rename track' })).toHaveFocus();
    /* Past the Enter commit's click guard (300 ms), which would swallow an immediate reopen. */
    await new Promise((done) => { setTimeout(done, 350); });
    await userEvent.click(page.getByRole('button', { name: 'Rename track' }));
    await expect.element(page.getByRole('textbox', { name: 'Track title' })).toHaveValue(track().title);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the draft when Dismiss is reached and pressed from the keyboard', async () => {
    const input = await failRename(vi.fn<(title: string) => Promise<void>>().mockRejectedValue(new Error('socket hang up')));
    await userEvent.tab();
    await expect.element(page.getByRole('button', { name: /^Dismiss The rename is unconfirmed/ })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByRole('alert')).toBeNull();
    await expect.element(input).toHaveValue('Kept draft');
    await expect.element(input).toHaveFocus();
  });
});


it('keeps the mobile workspace header and creation control reachable in a long workspace list', async () => {
  await page.viewport(390, 844);
  const onCreateArea = vi.fn();
  render(<div style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}><WorkspaceLevelOne {...navigation}
    areas={Array.from({ length: 24 }, (_, index) => ({ ...area, id: `area-${index}`, name: `Workspace ${index}` }))}
    tracksByArea={new Map()} isUnread={() => false}
    readError={null} readLoading={false} onRetryRead={vi.fn()} onOpenTrack={vi.fn()} onSelectArea={vi.fn()}
    onCreateArea={onCreateArea} /></div>);
  const list = document.querySelector<HTMLElement>('[data-nc-workspace-scroll]')!;
  list.scrollTop = list.scrollHeight;
  expect(list.scrollTop).toBeGreaterThan(0);
  const header = list.parentElement!.querySelector<HTMLElement>('header')!;
  expect(header.getBoundingClientRect().top).toBe(0);
  list.scrollTop = 0;
  const button = screen.getByRole('button', { name: 'New area' });
  await userEvent.click(button);
  expect(onCreateArea).toHaveBeenCalledOnce();
});
