import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { readTrackReportPayload } from '../../../../../core/domain/report.ts';
import '../../../styles/entry.css';
import { ReportDocument } from '../document/public.tsx';

afterEach(cleanup);

it.each([
  { theme: 'light', viewport: 1280, columns: 3, metricCount: 5 },
  { theme: 'dark', viewport: 1280, columns: 3, metricCount: 6 },
  { theme: 'dark', viewport: 390, columns: 2, metricCount: 5 },
])('renders inline primitives through the Report document in $theme at $viewport px', async ({ theme, viewport, columns, metricCount }) => {
  await page.viewport(viewport, 844);
  const report = readTrackReportPayload({
    blocks: [
      {
        id: 'metrics',
        kind: 'widget',
        payload: {
          use: 'builtin:metrics',
          data: { title: 'Service health', items: [
            {
              label: 'Latency', value: '42 ms', delta: '−8 ms', tone: 'good', sparkline: [50, 44, 42],
              note: 'Measured from the first successful request through the end of the release window.',
            },
            { label: 'Volume', value: '1.2M' },
            { label: 'Errors', value: '0.1%' },
            { label: 'Coverage', value: '93%' },
            { label: 'Availability', value: '99%' },
            { label: 'Throughput', value: '1K/s' },
          ].slice(0, metricCount) },
        },
      },
      {
        id: 'scale',
        kind: 'widget',
        payload: {
          use: 'builtin:scale',
          data: {
            title: 'Latency scale',
            current: { value: 165, label: 'Measured' },
            points: [
              { value: 118, label: 'A', display: '$118 forecast at the low end', note: 'First target', emphasis: true },
              { value: 165, label: 'B', display: '$165', note: 'Second target', tone: 'accent' },
              { value: 165, label: 'C', display: '$165 target' },
              { value: 178, label: 'D', display: '$178' },
              { value: 205, label: 'Limit', display: '$205 forecast at the high end' },
            ],
          },
        },
      },
      {
        id: 'table',
        kind: 'widget',
        payload: {
          use: 'builtin:table',
          data: {
            title: 'Delivery',
            columns: [{ key: 'result', label: 'OK' }],
            rows: [{ result: { text: '达标', check: true, meter: 0.8 } }],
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
  const note = metrics.querySelector('[title^="Measured from"]')!;
  expect(getComputedStyle(note).webkitLineClamp).toBe('2');
  expect(getComputedStyle(note).whiteSpace).toBe('normal');
  expect(getComputedStyle(grid).borderTopWidth).toBe('1px');
  const delta = await page.getByText('−8 ms').findElement();
  expect(getComputedStyle(delta).color).toBe(getComputedStyle(grid.querySelector('svg')!).color);

  const scale = page.getByRole('region', { name: 'Latency scale' });
  const scaleElement = await scale.findElement();
  const bounds = scaleElement.getBoundingClientRect();
  const ticks = Array.from(scaleElement.querySelectorAll('button'));
  const labels = ticks.map((tick) => tick.nextElementSibling!);
  expect(labels.map((label) => label.textContent)).toEqual([
    '$118 forecast at the low end', '$165', '$165 target', '$178', '$205 forecast at the high end',
  ]);
  const labelBounds = labels.map((label) => label.getBoundingClientRect());
  for (const [index, label] of labelBounds.entries()) {
    expect(label.left).toBeGreaterThanOrEqual(bounds.left);
    expect(label.right).toBeLessThanOrEqual(bounds.right);
    expect(label.top).toBeGreaterThan(ticks[index].getBoundingClientRect().top);
    for (const other of labelBounds.slice(index + 1)) {
      expect(label.right <= other.left || other.right <= label.left || label.bottom <= other.top || other.bottom <= label.top)
        .toBe(true);
    }
  }
  expect(getComputedStyle(labels[1]).fontSize).toBe('11.5px');
  expect(getComputedStyle(labels[1]).fontVariantNumeric).toBe('tabular-nums');
  expect(ticks[1].getBoundingClientRect().x).toBe(ticks[2].getBoundingClientRect().x);
  expect(labelBounds[1].top).toBeLessThan(labelBounds[2].top);

  const table = await page.getByRole('table', { name: 'Delivery' }).findElement();
  (table as HTMLElement).style.inlineSize = '50px';
  const check = table.querySelector('[aria-label="Passed"]')!.getBoundingClientRect();
  const cellLabel = (await page.getByText('达标').findElement()).getBoundingClientRect();
  expect(check.right).toBeLessThan(cellLabel.left);
  expect(check.top).toBeLessThan(cellLabel.bottom);
  expect(check.bottom).toBeGreaterThan(cellLabel.top);

  await scale.getByRole('button', { name: 'A · $118 forecast at the low end' }).click();
  await userEvent.tab();
  await expect.element(scale.getByRole('button', { name: 'B · $165' })).toHaveAttribute('aria-pressed', 'true');
  await expect.element(scale.getByText('Second target', { exact: false })).toBeVisible();
});
