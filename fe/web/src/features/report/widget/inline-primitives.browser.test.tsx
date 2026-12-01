import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { readTrackReportPayload } from '../../../../../core/domain/report.ts';
import '../../../styles/entry.css';
import { ReportDocument } from '../document/public.tsx';

afterEach(cleanup);

it.each([
  { theme: 'light', viewport: 1280, columns: 4 },
  { theme: 'dark', viewport: 390, columns: 2 },
])('renders inline primitives through the Report document in $theme at $viewport px', async ({ theme, viewport, columns }) => {
  await page.viewport(viewport, 844);
  const report = readTrackReportPayload({
    blocks: [
      {
        id: 'metrics',
        kind: 'widget',
        payload: {
          use: 'builtin:metrics',
          data: { title: 'Service health', items: [
            { label: 'Latency', value: '42 ms', delta: '−8 ms', tone: 'good', sparkline: [50, 44, 42] },
            { label: 'Volume', value: '1.2M' },
            { label: 'Errors', value: '0.1%' },
            { label: 'Coverage', value: '93%' },
          ] },
        },
      },
      {
        id: 'scale',
        kind: 'widget',
        payload: {
          use: 'builtin:scale',
          data: {
            title: 'Latency scale',
            unit: 'ms',
            current: { value: 42, label: 'Measured' },
            points: [
              { value: 40, label: 'A', note: 'First target', emphasis: true },
              { value: 40, label: 'B', note: 'Second target', tone: 'accent' },
              { value: 41, label: 'C', note: 'Clustered target' },
              { value: 100, label: 'Limit' },
            ],
          },
        },
      },
    ],
  });
  expect(report).not.toBeNull();
  render(<div data-theme={theme}><ReportDocument report={report} empty={<p>Empty</p>} /></div>);

  const metrics = await page.getByRole('region', { name: 'Service health' }).findElement();
  const grid = metrics.querySelector('dl')!;
  expect(getComputedStyle(grid).gridTemplateColumns.split(' ')).toHaveLength(columns);
  expect(getComputedStyle(grid).borderTopWidth).toBe('1px');
  const delta = await page.getByText('−8 ms').findElement();
  expect(getComputedStyle(delta).color).toBe(getComputedStyle(grid.querySelector('svg')!).color);

  const scale = page.getByRole('region', { name: 'Latency scale' });
  const scaleElement = await scale.findElement();
  const bounds = scaleElement.getBoundingClientRect();
  const ticks = Array.from(scaleElement.querySelectorAll('button'));
  const [first, second, third, last] = ticks.map((tick) => tick.getBoundingClientRect());
  expect(first.y).toBeLessThan(second.y);
  expect(second.y).toBeLessThan(third.y);
  expect(first.x).toBe(second.x);
  expect(first.left).toBeGreaterThanOrEqual(bounds.left);
  expect(last.right).toBeLessThanOrEqual(bounds.right);

  await scale.getByRole('button', { name: 'A · 40 ms' }).click();
  await userEvent.tab();
  await expect.element(scale.getByRole('button', { name: 'B · 40 ms' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(scale.getByText('Second target', { exact: false })).toBeVisible();
});
