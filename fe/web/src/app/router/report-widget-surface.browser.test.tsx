import '../../styles/entry.css';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import rangeAxisHtml from '../../../../../templates/equity-research/widgets/range-axis.html?raw';
import { sessionReply } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureSnapshot, fixtureTrack, fixtureWidgetReport } from './session-contract-fixture.ts';

declare module 'vitest/browser' {
  interface BrowserCommands {
    focusReportWidgetElement(title: string, selector: string): Promise<void>;
    reportWidgetElementHasFocus(title: string, selector: string): Promise<boolean>;
  }
}

// Frozen widget HTML uses the original opaque background contract.
const legacyHtml = `<!doctype html>
<html><head><style>
  :root { --bg: #fdfcfa; }
  html, body { background: var(--bg); }
</style></head><body>
  <script>
    window.addEventListener('message', event => {
      if (event.source === window.parent && event.data.type === 'perga:theme') {
        document.documentElement.style.setProperty('--bg', event.data.tokens.bg);
      }
    });
    window.parent.postMessage({ type: 'perga:ready' }, '*');
  </script>
</body></html>`;

afterEach(async () => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
  await page.viewport(1280, 800);
});

function renderWidgetReport(theme: string) {
  const track = fixtureTrack('project', { areaId: 'project-area', templateId: 'invest' });
  const report = fixtureWidgetReport([
    { title: 'Frozen valuation', use: './widgets/legacy.html', view: 'legacy' },
    { title: 'Valuation range', use: './widgets/range-axis.html', view: 'valuationAxis' },
  ]);
  renderDailyFixture({
    initial: '/track/project',
    themeStorage: { getItem: () => theme, setItem: () => {} },
    reply: request => {
      if (request.path === '/api/v1/tracks/project') return sessionReply(fixtureSnapshot(track, [], report));
      if (request.path === '/api/v1/tracks/project/views') {
        return sessionReply({
          templateId: 'invest', diagnostics: [], dataRev: 0, flowRev: 0,
          widgets: { './widgets/legacy.html': legacyHtml, './widgets/range-axis.html': rangeAxisHtml },
          views: { legacy: {}, valuationAxis: { points: [{ value: 80 }, { value: 100 }] } },
        });
      }
    },
  });
}

async function expectWidgetsOnSurface(frame: HTMLIFrameElement, desktop: boolean) {
  const main = frame.closest('main')!;
  const expected = desktop ? getComputedStyle(main, '::before').backgroundColor : getComputedStyle(document.body).backgroundColor;
  expect(expected).not.toBe('rgba(0, 0, 0, 0)');
  await expect.poll(() => commands.readReportWidgetBackground('legacy', 'body')).toBe(expected);
  await expect.poll(() => commands.readReportWidgetBackground('valuationAxis', 'body')).toBe('rgba(0, 0, 0, 0)');
  await expect.poll(() => commands.readReportWidgetBackground('valuationAxis', '.target-btn[aria-pressed="false"] .target-tick')).toBe(expected);
  return expected;
}

function setViewport(desktop: boolean) {
  return desktop ? page.viewport(1440, 900) : page.viewport(390, 844);
}

it.each([
  ['light', 'desktop'], ['dark', 'desktop'], ['light', 'mobile'], ['dark', 'mobile'],
] as const)('matches the Report surface in %s starting on %s', async (theme, viewport) => {
  const desktop = viewport === 'desktop';
  await setViewport(desktop);
  renderWidgetReport(theme);
  const frame = await screen.findByTitle<HTMLIFrameElement>('legacy');
  const initialSurface = await expectWidgetsOnSurface(frame, desktop);

  await setViewport(!desktop);
  expect(screen.getByTitle('legacy')).toBe(frame);
  expect(await expectWidgetsOnSurface(frame, !desktop)).not.toBe(initialSurface);
});

it('updates mounted widgets on live theme changes and preserves range axis focus', async () => {
  await setViewport(true);
  renderWidgetReport('light');
  const frame = await screen.findByTitle<HTMLIFrameElement>('legacy');
  const lightSurface = await expectWidgetsOnSurface(frame, true);
  const target = '.target-btn[aria-pressed="true"]';
  await commands.focusReportWidgetElement('valuationAxis', target);
  expect(await commands.reportWidgetElementHasFocus('valuationAxis', target)).toBe(true);

  document.documentElement.dataset.theme = 'dark';
  expect(await expectWidgetsOnSurface(frame, true)).not.toBe(lightSurface);
  expect(screen.getByTitle('legacy')).toBe(frame);
  expect(await commands.reportWidgetElementHasFocus('valuationAxis', target)).toBe(true);

  document.documentElement.dataset.theme = 'light';
  expect(await expectWidgetsOnSurface(frame, true)).toBe(lightSurface);
  expect(screen.getByTitle('legacy')).toBe(frame);
  expect(await commands.reportWidgetElementHasFocus('valuationAxis', target)).toBe(true);
});
