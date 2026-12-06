import '../../styles/entry.css';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { detectShortcutPlatform } from '../../ui/shortcut/public.ts';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';
import { fixtureReport, fixtureSession, fixtureSessionSearchItem, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

afterEach(() => { cleanup(); document.getElementById('root')?.remove(); });

it.each(['light', 'dark'] as const)('uses a neutral selection and accent match text in the %s palette', async theme => {
  await page.viewport(1440, 900);
  renderSessionFixture({
    themeStorage: { getItem: () => theme, setItem: () => undefined },
    reply: request => request.path.startsWith('/api/v1/sessions/search')
      ? sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: null }) : undefined,
  });
  await expect.element(page.getByRole('button', { name: 'Search conversations', exact: true })).toBeVisible();
  await userEvent.keyboard('{Control>}k{/Control}');
  await page.getByRole('combobox', { name: 'Search conversations' }).fill('Other');
  const option = await page.getByRole('option', { selected: true }).findElement();
  const match = option.querySelector('mark');
  expect(match?.textContent).toBe('Other');

  const { container } = render(<div hidden style={{ backgroundColor: 'var(--selection-bg)', color: 'var(--accent)' }} />);
  const reference = getComputedStyle(container.firstElementChild!);
  expect(getComputedStyle(option).backgroundColor).toBe(reference.backgroundColor);
  expect(getComputedStyle(match!).color).toBe(reference.color);
});

it('opens same- and cross-Track transcripts from the file reader via the sidebar trigger and shortcut', async () => {
  await page.viewport(1440, 900);
  const other = fixtureSession('project-conversation', 'project', { title: 'Cross Track conversation' });
  const project = fixtureTrack('project', { areaId: 'project-area', title: 'Target project' });
  const view = renderSessionFixture({
    initial: '/track/daily?file=notes.txt&line=76#prose',
    reply: request => {
      if (request.path.startsWith('/api/v1/sessions/search')) return sessionReply({
        items: [
          fixtureSessionSearchItem({ sessionId: other.id, title: other.title, trackId: project.id, trackTitle: project.title }),
          fixtureSessionSearchItem(),
        ],
        nextCursor: null,
      });
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(project, [other], fixtureReport('# Target Report')));
      if (request.path.includes('/tracks/daily/files?')) return sessionReply({
        relativePath: 'notes.txt', isDirectory: false, content: Array.from({ length: 120 }, (_, i) => `Note ${i + 1}`).join('\n'), truncated: false,
      });
      if (request.path.includes('/sessions/project-conversation/items?')) {
        return sessionReply(sessionPage(other, [sessionItem(other.id, 1, 'Cross Track transcript.')]));
      }
      return undefined;
    },
  });
  view.items.set('second-planner', [sessionItem('second-planner', 1, 'Same Track transcript.')]);
  const file = page.getByRole('region', { name: 'File notes.txt' });
  const highlighted = () => file.element().querySelector('[data-nc-code-highlight-line]')?.textContent;
  await expect.element(file).toBeVisible();
  await expect.poll(highlighted).toBe('Note 76');
  const trigger = page.getByRole('button', { name: 'Search conversations', exact: true });
  const searchRow = trigger.element();
  const todayRow = page.getByRole('button', { name: 'Today', exact: true }).element() as HTMLElement;
  const primaryNav = todayRow.closest('[data-nc-primary-nav]');
  expect(primaryNav?.firstElementChild).toBe(searchRow.parentElement);
  const searchBounds = searchRow.getBoundingClientRect();
  const todayBounds = todayRow.getBoundingClientRect();
  expect(searchBounds.height).toBeCloseTo(todayBounds.height, 0);
  expect(todayBounds.top - searchBounds.bottom).toBeCloseTo(8, 0);
  const iconCenter = (row: Element) => {
    const icon = row.querySelector('svg')!.getBoundingClientRect();
    return icon.left + icon.width / 2;
  };
  expect(iconCenter(searchRow)).toBeCloseTo(iconCenter(todayRow), 0);
  await expect.element(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
  const label = trigger.getByText('Search', { exact: true });
  const shortcut = trigger.getByText(detectShortcutPlatform() === 'apple' ? '⌘K' : 'Ctrl+K', { exact: true });
  await expect.element(shortcut).toHaveAttribute('aria-hidden', 'true');
  for (const part of [label, shortcut]) {
    await expect.element(part).toBeVisible();
    expect(part.element().scrollWidth).toBeLessThanOrEqual(part.element().clientWidth);
  }
  const start = view.router.history.location;
  const length = view.router.history.length;
  const expectPalette = async () => {
    await expect.element(page.getByRole('combobox', { name: 'Search conversations' })).toHaveFocus();
    await expect.element(page.getByRole('option', { name: /Other conversation/ })).toBeVisible();
  };

  await trigger.click();
  await expectPalette();
  await userEvent.keyboard('{ArrowDown}{Enter}');
  const same = page.getByRole('complementary', { name: 'Other conversation', exact: true });
  await expect.element(same.getByText('Same Track transcript.')).toBeVisible();
  await expect.element(same.getByRole('combobox', { name: 'Message' })).toHaveFocus();
  expect(view.router.history.location).toEqual(start);
  expect(view.router.history.length).toBe(length);
  await same.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.poll(highlighted).toBe('Note 76');

  await userEvent.keyboard('{Control>}k{/Control}');
  await expectPalette();
  await userEvent.keyboard('{Enter}');
  const cross = page.getByRole('complementary', { name: 'Cross Track conversation', exact: true });
  await expect.element(cross.getByText('Cross Track transcript.')).toBeVisible();
  await expect.element(cross.getByRole('combobox', { name: 'Message' })).toHaveFocus();
  expect(view.router.history.location.href).toBe('/track/project');
  expect(view.router.history.length).toBe(length + 1);
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
  await cross.getByRole('button', { name: 'Close conversation', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Target Report' })).toBeVisible();
  act(() => view.router.history.back());
  await expect.element(file).toBeVisible();
  expect(view.router.history.location.href).toBe(start.href);
});

it('opens the palette from mobile Workspace and jumps to the original session', async () => {
  await page.viewport(414, 896);
  const searchPath = '/api/v1/sessions/search';
  const view = renderSessionFixture({ initial: '/workspace', reply: request => {
    if (request.path === searchPath) return sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: 'next' });
    if (request.path === `${searchPath}?cursor=next`) return sessionReply({ items: [], nextCursor: null });
    return undefined;
  } });
  view.items.set('second-planner', [sessionItem('second-planner', 1, 'Mobile search transcript.')]);
  await page.getByRole('button', { name: 'Search conversations', exact: true }).click();
  const search = page.getByRole('dialog', { name: 'Search conversations' });
  const loadMore = search.getByRole('button', { name: 'Load more' });
  const hints = search.getByText('Navigate', { exact: false });
  await expect.element(loadMore).toBeVisible();
  await expect.element(hints).not.toBeVisible();
  const footer = loadMore.element().parentElement!;
  await loadMore.click();
  await expect.poll(() => getComputedStyle(footer).display).toBe('none');
  await page.getByRole('option', { name: /Other conversation/ }).click();
  await expect.element(page.getByText('Mobile search transcript.', { exact: true })).toBeVisible();
  expect(view.router.history.location.href).toBe('/track/daily');
  expect(view.router.history.location.state.ncOpenSession).toBeUndefined();
});

it('stacks a Search dialog over Settings and restores focus on Escape', async () => {
  await page.viewport(1440, 900);
  renderSessionFixture({
    initial: '/settings',
    reply: request => request.path.startsWith('/api/v1/sessions/search')
      ? sessionReply({ items: [fixtureSessionSearchItem()], nextCursor: null }) : undefined,
  });
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const planners = settings.getByRole('button', { name: 'Planners', exact: true });
  await expect.element(planners).toBeVisible();
  const settingsDialog = settings.element();
  const settingsPortal = settingsDialog.closest('[data-nc-dialog-portal]')!;
  (planners.element() as HTMLElement).focus();

  await userEvent.keyboard('{Control>}k{/Control}');
  const search = page.getByRole('dialog', { name: 'Search conversations', exact: true });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  expect(document.querySelectorAll('[data-nc-dialog-portal]')).toHaveLength(2);
  expect(search.element().closest('[inert]')).toBeNull();
  expect(settingsPortal.hasAttribute('inert')).toBe(true);
  expect(settingsPortal.getAttribute('aria-hidden')).toBe('true');
  expect(document.getElementById('root')?.hasAttribute('inert')).toBe(true);

  await userEvent.keyboard('{Escape}');
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(planners).toHaveFocus();
  expect(settings.element()).toBe(settingsDialog);
  expect(settingsPortal.hasAttribute('inert')).toBe(false);
  expect(document.getElementById('root')?.hasAttribute('inert')).toBe(true);
});
