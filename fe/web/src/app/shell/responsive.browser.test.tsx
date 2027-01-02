import { cleanup, render } from '@testing-library/react';
import { page } from 'vitest/browser';
import { afterEach, describe, expect, it } from 'vitest';

import '../../styles/entry.css';
import styles from './shell.module.css';
import { setup } from './mobile-browser-fixture.tsx';

afterEach(cleanup);

function ShellProbe({ state }: { state: 'auto' | 'expanded' | 'collapsed' }) {
  const modifier = state === 'expanded' ? styles.shellExpanded
    : state === 'collapsed' ? styles.shellCollapsed : '';
  return <div data-testid={state} className={`${styles.shell} ${modifier}`}><aside /><main /></div>;
}

describe('responsive shell layout', () => {
  it('centers the canonical gate seal and serif wordmark on the desktop navigation grid', async () => {
    await page.viewport(1400, 900);
    setup('/');
    const brand = await page.getByRole('button', { name: 'Go to Today', exact: true }).findElement();
    const rail = brand.closest('nav')!;
    const today = await page.getByRole('button', { name: 'Today', exact: true }).findElement();
    const avatar = await page.getByRole('button', { name: /^Account menu for / }).findElement();
    const mark = brand.querySelector('svg[data-nc-brand-mark="default"]')!;
    expect(mark).not.toBeNull();
    expect(mark.getAttribute('viewBox')).toBe('0 0 384 384');
    expect(mark.getAttribute('fill')).toBe('currentColor');

    const badge = mark.parentElement!;
    const wordmark = brand.lastElementChild!;
    const markBox = mark.getBoundingClientRect();
    const badgeBox = badge.getBoundingClientRect();
    const brandBox = brand.getBoundingClientRect();
    expect(markBox).toMatchObject({ width: 21, height: 21 });
    expect(badgeBox).toMatchObject({ width: 28, height: 28, left: today.getBoundingClientRect().left });
    expect(brandBox.height).toBe(28);
    expect(getComputedStyle(badge).borderRadius).toBe('8px');
    expect(wordmark.textContent).toBe('Perga');
    expect(getComputedStyle(wordmark).fontFamily).toContain('Newsreader');
    expect(getComputedStyle(wordmark)).toMatchObject({ fontSize: '19px', fontWeight: '500', lineHeight: '19px' });

    const centerY = (box: DOMRect) => box.top + box.height / 2;
    for (const element of [badge, mark, wordmark]) {
      expect(getComputedStyle(element)).toMatchObject({ transform: 'none', translate: 'none' });
      expect(centerY(element.getBoundingClientRect())).toBe(centerY(brandBox));
    }
    const centerX = (box: DOMRect) => box.left + box.width / 2;
    expect(centerX(markBox)).toBe(centerX(badgeBox));
    const areaDisclosure = rail.querySelector<HTMLElement>('button[aria-label^="Collapse area "]');
    if (areaDisclosure !== null) {
      expect(centerX(badgeBox)).toBe(centerX(areaDisclosure.querySelector('svg')!.getBoundingClientRect()));
    }
    expect(today.querySelector('svg')?.classList.contains('lucide-calendar-days')).toBe(true);
    expect(await document.fonts.load('500 19px Newsreader', 'Perga')).toHaveLength(1);

    expect(today.getAttribute('aria-current')).toBe('page');
    const { container } = render(<div style={{ boxShadow: 'var(--shadow-sheet)' }} />);
    const sheet = container.firstElementChild!;
    const root = document.documentElement;
    const originalTheme = root.dataset.theme;
    try {
      for (const theme of ['light', 'dark']) {
        root.dataset.theme = theme;
        const { backgroundColor, boxShadow } = getComputedStyle(badge);
        expect(getComputedStyle(root).colorScheme).toBe(theme);
        expect(backgroundColor).not.toBe(getComputedStyle(rail).backgroundColor);
        expect(boxShadow).toBe(getComputedStyle(sheet).boxShadow);
        expect(boxShadow).not.toBe('none');
        expect(getComputedStyle(today).boxShadow).toBe(boxShadow);
        expect(getComputedStyle(avatar).boxShadow).toBe(boxShadow);
        expect(getComputedStyle(mark).fill).not.toBe(backgroundColor);
      }
    } finally {
      if (originalTheme === undefined) delete root.dataset.theme;
      else root.dataset.theme = originalTheme;
    }
  });

  it('uses one content column below the compact boundary and preserves desktop rail choices above it', async () => {
    render(<><ShellProbe state="auto" /><ShellProbe state="expanded" /><ShellProbe state="collapsed" /></>);

    await page.viewport(900, 700);
    expect(getComputedStyle(document.querySelector('[data-testid="auto"]')!).gridTemplateColumns).toBe('900px');
    expect(getComputedStyle(document.querySelector('[data-testid="expanded"]')!).gridTemplateColumns).toBe('900px');
    expect(getComputedStyle(document.querySelector('[data-testid="collapsed"]')!).gridTemplateColumns).toBe('900px');

    await page.viewport(390, 844);
    expect(getComputedStyle(document.querySelector('[data-testid="auto"]')!).gridTemplateColumns).toBe('390px');

    await page.viewport(1400, 900);
    expect(getComputedStyle(document.querySelector('[data-testid="auto"]')!).gridTemplateColumns).toBe('272px 1128px');
    expect(getComputedStyle(document.querySelector('[data-testid="expanded"]')!).gridTemplateColumns).toBe('272px 1128px');
    expect(getComputedStyle(document.querySelector('[data-testid="collapsed"]')!).gridTemplateColumns).toBe('1400px');
  });

  it('gives Workspace the full mobile viewport and replaces it at the desktop breakpoint', async () => {
    await page.viewport(390, 844);
    const router = setup('/workspace');
    const heading = await page.getByRole('heading', { name: 'Workspace', exact: true }).findElement();
    const frame = heading.closest('main')!.getBoundingClientRect();
    expect(frame.left).toBe(0);
    expect(frame.width).toBe(390);
    expect(frame.bottom).toBe(844);
    expect(page.getByRole('form', { name: 'Quick chat' }).query()).toBeNull();
    await page.viewport(1400, 900);
    await expect.poll(() => router.state.location.pathname).toBe('/');
    expect(router.history.length).toBe(1);
    await expect.element(page.getByRole('navigation', { name: 'Workspace' })).toBeVisible();
  });
});

it('publishes --mobile-keyboard-inset on initial compact mount, updates on viewport resize, and cleans up on desktop', async () => {
  await page.viewport(390, 844);
  const viewport = window.visualViewport!;
  const descriptors = ['height', 'offsetTop'].map((key) => Object.getOwnPropertyDescriptor(viewport, key));
  try {
    Object.defineProperty(viewport, 'height', { configurable: true, value: 544 });
    Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: 0 });
    setup('/track/w1');
    const dock = await page.getByRole('textbox', { name: 'Chat message', exact: true }).findElement() as HTMLElement;
    const shell = dock.closest<HTMLElement>('[style*="--mobile-keyboard-inset"]')!;
    expect(shell.style.getPropertyValue('--mobile-keyboard-inset')).toBe('300px');
    expect(dock.getBoundingClientRect().bottom).toBeLessThanOrEqual(544);

    Object.defineProperty(viewport, 'height', { configurable: true, value: 644 });
    viewport.dispatchEvent(new Event('resize'));
    await expect.poll(() => shell.style.getPropertyValue('--mobile-keyboard-inset')).toBe('200px');
    expect(dock.getBoundingClientRect().bottom).toBeLessThanOrEqual(644);

    await page.viewport(1400, 900);
    await expect.poll(() => shell.style.getPropertyValue('--mobile-keyboard-inset')).toBe('');
  } finally {
    ['height', 'offsetTop'].forEach((key, index) => {
      const descriptor = descriptors[index];
      if (descriptor === undefined) Reflect.deleteProperty(viewport, key);
      else Object.defineProperty(viewport, key, descriptor);
    });
    viewport.dispatchEvent(new Event('resize'));
  }
});
