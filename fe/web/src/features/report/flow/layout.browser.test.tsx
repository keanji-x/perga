import { cleanup, render, within } from '@testing-library/react';
import type { CDPSession } from '@vitest/browser-playwright';
import { afterEach, expect, it, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { flowProjectionSchema } from '../../../../../core/domain/report-flow.ts';
import type { TrackReport } from '../../../../../core/domain/report.ts';
import { templateViewsProjectionSchema } from '../../../../../core/domain/report-widget.ts';
import '../../../styles/entry.css';
import { ReportDocument } from '../document/public.tsx';
import type { ReportFlowBlockProps } from './public.tsx';

afterEach(cleanup);

it.each([false, true])('requests a probe and resumes a paused watch from the report (explicit widget = %s)', async (explicit) => {
  const templateViews = templateViewsProjectionSchema.parse({ flow: { nodes: [
    { id: 'waiting', title: 'Waiting watch', doKind: 'watch', status: 'waiting' },
    { id: 'paused', title: 'Paused watch', doKind: 'watch', status: 'done', repeat: true, outcome: 'blocked' },
  ] } });
  const report: TrackReport | null = explicit ? { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'widget', kind: 'widget', payload: { use: 'builtin:flow' } },
  ] } : null;
  const control = vi.fn<NonNullable<ReportFlowBlockProps['onControlFlowNode']>>(nodeId => Promise.resolve({
    nodeId, action: 'probe', effect: nodeId === 'paused' ? 'resumed' : 'probing_now',
    node: templateViews.flow!.nodes.find(node => node.id === nodeId)!,
  }));
  render(<ReportDocument report={report} templateViews={templateViews} empty={null} onControlFlowNode={control} />);

  await page.getByRole('button', { name: /Waiting watch/ }).click();
  await page.getByRole('button', { name: 'Probe now' }).click();
  await expect.element(page.getByText('Probe requested.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Paused watch/ }).click();
  await page.getByRole('button', { name: 'Resume & probe' }).click();
  await expect.element(page.getByText('Watch resumed.', { exact: true })).toBeVisible();
  expect(control.mock.calls).toEqual([['waiting'], ['paused']]);
});

it('folds four Flow layers at the report stage width left by a drawer at 1440px', async () => {
  await page.viewport(1440, 900);
  const flow = flowProjectionSchema.parse({ nodes: [
    { id: 'plan', title: 'Plan', status: 'done', outcome: 'ok' },
    { id: 'build', title: 'Build', status: 'done', outcome: 'ok', whenKind: 'after', after: [{ node: 'plan' }] },
    { id: 'verify', title: 'Verify', status: 'running', model: 'GPT', whenKind: 'after', after: [{ node: 'build' }],
      outcomeSummary: 'Checking the theme and geometry.',
      gates: [{ label: 'theme:check', status: 'pass', detail: '412ms' },
        { label: 'lint:css', status: 'pass', detail: '690ms' }] },
    { id: 'review', title: 'Review', whenKind: 'after', after: [{ node: 'verify' }] },
  ] });

  const templateViews = templateViewsProjectionSchema.parse({ flow });
  const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'target', kind: 'prose', payload: { markdown: '# Target\n\nReview the Flow.' } },
    { id: 'findings', kind: 'prose', payload: { markdown: '# Findings\n\nReview the output.' } },
  ] };
  const stage = (inlineSize: number) => <div style={{ inlineSize }}>
    <ReportDocument report={report} templateViews={templateViews} empty={null} />
  </div>;
  const view = render(stage(800));
  const flowRegion = page.getByRole('region', { name: 'Flow', exact: true });
  const region = await flowRegion.findElement() as HTMLElement;
  const readLayers = () => [...region.querySelectorAll('[data-nc-flow-layer]')].map(layer => layer.getBoundingClientRect());
  const rowCount = () => new Set(readLayers().map(layer => layer.top)).size;
  expect(readLayers()).toHaveLength(4);
  expect(rowCount()).toBe(1);
  await expect.element(flowRegion.getByRole('button', { name: 'Plan', exact: true, pressed: false })).toHaveAccessibleDescription('Completed');

  // The DOM snapshot includes generated counter text as painted by Chromium.
  const session: CDPSession = cdp();
  const { documents, strings } = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
  const painted = documents.flatMap(({ layout }) => layout.text.map(index => strings[index]).filter(Boolean));
  expect(['Target', 'Findings'].map(heading => painted[painted.indexOf(heading) - 1])).toEqual(['01', '02']);

  view.rerender(stage(640));
  expect(rowCount()).toBe(2);
  const [first, second, third, fourth] = readLayers();
  expect(first.top).toBe(second.top);
  expect(third.top).toBe(fourth.top);
  expect(third.top).toBeGreaterThan(first.top);
  expect(first.left).toBe(third.left);
  expect(second.left).toBe(fourth.left);

  const detail = within(region).getByRole('article', { name: 'Verify' });
  const heading = within(detail).getByRole('heading', { name: 'Verify' });
  expect(getComputedStyle(heading).fontSize).toBe('14px');
  expect(getComputedStyle(detail).borderInlineStartStyle).toBe('solid');
  expect(getComputedStyle(region).borderBlockStartWidth).toBe('1px');
  expect(getComputedStyle(region).borderBlockEndWidth).toBe('1px');
  expect(detail.getBoundingClientRect().bottom).toBeLessThan(region.getBoundingClientRect().bottom);
  const gates = detail.querySelector<HTMLElement>('footer[aria-label="Gate verification citations"]')!;
  expect(within(gates).getByText('Gates')).toBeTruthy();
  expect(within(gates).getByText('theme:check').getBoundingClientRect().top)
    .toBe(within(gates).getByText('lint:css').getBoundingClientRect().top);
  expect(region.querySelectorAll('svg[data-nc-activity="working"]')).toHaveLength(1);
  expect(region.textContent).not.toContain('Running');

  view.rerender(stage(800));
  expect(rowCount()).toBe(1);
});

it('keeps archive-only Flow borderless and opens its runs below the trigger', async () => {
  const templateViews = templateViewsProjectionSchema.parse({ flow: {
    nodes: [],
    archived: [{ id: 'review', title: 'Review', status: 'done', outcome: 'ok', archivedAtMs: 1_760_000_000_000 }],
  } });
  render(<ReportDocument report={null} templateViews={templateViews} empty={null} />);

  const flow = page.getByRole('region', { name: 'Flow', exact: true });
  const region = await flow.findElement();
  const toggle = flow.getByRole('button', { name: 'Archived (1)', expanded: false });
  const button = await toggle.findElement();
  expect(getComputedStyle(region).borderBlockStartWidth).toBe('0px');
  expect(getComputedStyle(region).borderBlockEndWidth).toBe('0px');
  expect(getComputedStyle(button.parentElement!).borderBlockStartWidth).toBe('0px');
  expect(getComputedStyle(button).borderBlockStartWidth).toBe('0px');
  await expect.element(flow.getByRole('heading')).not.toBeInTheDocument();

  await toggle.click();
  await expect.element(flow.getByRole('button', { name: 'Archived (1)', expanded: true })).toBeVisible();
  const table = flow.getByRole('table', { name: 'Archived flow steps' });
  await expect.element(table.getByText('Review')).toBeVisible();
  expect((await table.findElement()).getBoundingClientRect().top).toBeGreaterThan(button.getBoundingClientRect().bottom);
});

it('shows the command and watch timing details', async () => {
  const startedAtMs = new Date(2026, 11, 7, 10).getTime();
  const flow = flowProjectionSchema.parse({ nodes: [
    { id: 'build', title: 'Build', cmd: 'build', status: 'running', timeout: '15m', startedAtMs },
    {
      id: 'watch', title: 'Rollout', doKind: 'watch', status: 'waiting',
      timeout: '24h', probeTimeout: '60s', initialDelay: '2m', watchProgress: {
        probeKind: 'cmd', label: 'Rollout', timeoutAtMs: startedAtMs + 86_400_000,
        detail: 'Probe timed out after 60s (1/3); retrying',
      },
    },
  ] });
  const templateViews = templateViewsProjectionSchema.parse({ flow });
  render(<ReportDocument report={null} templateViews={templateViews} empty={null} />);

  const region = page.getByRole('region', { name: 'Flow', exact: true });
  await region.getByRole('button', { name: /\bBuild\b/ }).click();
  const build = region.getByRole('article', { name: 'Build' });
  await expect.element(build.getByText('Timeout 15m', { exact: true })).toBeVisible();
  await expect.element(build.getByText('Expected deadline 12-07 10:15')).toBeVisible();

  await region.getByRole('button', { name: /\bRollout\b/ }).click();
  const watch = region.getByRole('article', { name: 'Rollout' });
  await expect.element(watch.getByText('Timeout 24h', { exact: true })).toBeVisible();
  await expect.element(watch.getByText('Probe timeout 60s')).toBeVisible();
  await expect.element(watch.getByText('Initial delay 2m')).toBeVisible();
  await expect.element(watch.getByText('Deadline 12-08 10:00')).toBeVisible();
  await expect.element(watch.getByText('Probe timed out after 60s (1/3); retrying')).toBeVisible();
});
