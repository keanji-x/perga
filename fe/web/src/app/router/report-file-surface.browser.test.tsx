import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { README_FILE_URL, renderReadmeFixture } from './report-readme-fixture.tsx';

afterEach(async () => {
  cleanup();
  document.getElementById('root')?.remove();
  document.documentElement.removeAttribute('data-theme');
  await page.viewport(1280, 800);
});

function fileLayer() { return document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!; }

async function expectFileOnSurface(desktop: boolean) {
  const main = fileLayer().closest('main')!;
  const expected = desktop ? getComputedStyle(main, '::before').backgroundColor : getComputedStyle(document.body).backgroundColor;
  expect(expected).not.toBe('rgba(0, 0, 0, 0)');
  await expect.poll(() => getComputedStyle(fileLayer()).backgroundColor).toBe(expected);
  return expected;
}

function setViewport(desktop: boolean) {
  return desktop ? page.viewport(1440, 900) : page.viewport(390, 844);
}

it.each([
  ['light', 'desktop'], ['dark', 'desktop'], ['light', 'mobile'], ['dark', 'mobile'],
] as const)('matches the file viewer to the Report surface in %s starting on %s', async (theme, viewport) => {
  const desktop = viewport === 'desktop';
  await setViewport(desktop);
  renderReadmeFixture(README_FILE_URL);
  await expect.element(page.getByRole('region', { name: 'File docs/README.md' })
    .getByRole('heading', { name: 'Documentation', exact: true })).toBeVisible();
  document.documentElement.dataset.theme = theme;
  const layer = fileLayer();
  const initialSurface = await expectFileOnSurface(desktop);

  await setViewport(!desktop);
  expect(fileLayer()).toBe(layer);
  expect(await expectFileOnSurface(!desktop)).not.toBe(initialSurface);
});
