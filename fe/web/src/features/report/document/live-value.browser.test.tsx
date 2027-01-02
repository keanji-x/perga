import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { ReportPergaRef } from '../../../../../core/domain/perga-ref.ts';
import { readTrackReportPayload } from '../../../../../core/domain/report.ts';
import { templateViewsProjectionSchema } from '../../../../../core/domain/report-widget.ts';
import '../../../styles/entry.css';
import { ProseBlock, ReportDocument } from './public.tsx';

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

it('refreshes prose and GFM cells together with distinct fact and computed provenance', async () => {
  const report = readTrackReportPayload({
    blocks: [{
      id: 'valuation', kind: 'prose', payload: { markdown: [
        'Portfolio value is **[Total](perga://val/holdings/total?fmt=currency:USD&tone=sign)**.',
        '',
        '| Asset | Price |',
        '| --- | ---: |',
        '| 0700.HK | [Latest price](perga://data/quotes/0700.HK/price?fmt=currency:USD) |',
      ].join('\n') },
    }],
  });
  const first = templateViewsProjectionSchema.parse({
    dataRev: 1, computeRev: 4,
    data: {
      _meta: { updatedAt: '2026-12-05T10:02:00Z', source: 'track patch' },
      holdings: { total: 12000, _meta: { source: 'Manual valuation' } },
      quotes: { '0700.HK': { price: 142.8, _meta: { updatedAt: '2026-12-05T10:00:00Z', source: 'Market feed' } } },
    },
    computed: { holdings: { total: 14280 } },
  });
  const { rerender } = render(<ReportDocument report={report} templateViews={first} empty={null} />);
  const total = screen.getByRole('button', { name: 'Total: $14,280.00' });
  expect(total.dataset.ncTone).toBe('good');
  await userEvent.click(total);
  const computedDialog = await screen.findByRole('dialog', { name: 'Total' });
  const computed = within(computedDialog);
  expect(computed.getByText('val:holdings/total')).toBeTruthy();
  expect(computed.getByText('Data revision').nextElementSibling?.textContent).toBe('1');
  expect(computed.getByText('Compute revision').nextElementSibling?.textContent).toBe('4');
  expect(computed.queryByText('Source')).toBeNull();
  expect(computed.queryByText('Manual valuation')).toBeNull();
  expect(computed.queryByText('track patch')).toBeNull();
  expect(getComputedStyle(computedDialog.querySelector('dl')!).alignItems).toBe('baseline');
  await userEvent.keyboard('{Escape}');
  await waitFor(() => { expect(screen.queryByRole('dialog', { name: 'Total' })).toBeNull(); });

  const table = within(screen.getByRole('table'));
  const price = table.getByRole('button', { name: 'Latest price: $142.80' });
  await userEvent.click(price);

  const dialog = await screen.findByRole('dialog', { name: 'Latest price' });
  const details = within(dialog);
  expect(details.getByText('Latest price')).toBeTruthy();
  expect(details.getByText('data:quotes/0700.HK/price')).toBeTruthy();
  expect(details.getByText('142.8')).toBeTruthy();
  expect(details.getByText('2026-12-05T10:00:00Z')).toBeTruthy();
  expect(details.getByText('Market feed')).toBeTruthy();

  const latest = templateViewsProjectionSchema.parse({
    ...first, dataRev: 2,
    data: { quotes: { '0700.HK': { price: 150, _meta: { source: 'Next quote' } } } },
    computed: { holdings: { total: 15000 } },
  });
  rerender(<ReportDocument report={report} templateViews={{ status: 'ready', projection: latest }} empty={null} />);
  expect(screen.getByRole('button', { name: 'Total: $15,000.00' })).toBe(total);
  expect(table.getByRole('button', { name: 'Latest price: $150.00' })).toBe(price);
  expect(details.getByText('150')).toBeTruthy();
  expect(details.getByText('Next quote')).toBeTruthy();
  expect(details.queryByText('Market feed')).toBeNull();

  await userEvent.keyboard('{Escape}');
  await waitFor(() => { expect(screen.queryByRole('dialog', { name: 'Latest price' })).toBeNull(); });
  expect(document.activeElement).toBe(price);
});

it('preserves authored labels when the projection is loading or the destination is inert', () => {
  const markdown = 'The [*quote*](perga://data/price?fmt=currency:USD) was updated.';
  const projection = templateViewsProjectionSchema.parse({ data: { price: 12 } });
  const { rerender } = render(<ProseBlock markdown={markdown} blockId={null} templateViews={{ status: 'loading' }} />);
  expect(screen.getByText('quote').tagName).toBe('EM');
  expect(screen.queryByRole('button')).toBeNull();

  rerender(<ProseBlock markdown={markdown} blockId={null} templateViews={projection} destinationMode="inert" />);
  expect(screen.getByText('quote').tagName).toBe('EM');
  expect(screen.queryByRole('button')).toBeNull();

  const legacyReport = { pinnedMarkdown: '', pinnedRev: 0, body: markdown, summary: '', blocks: null };
  rerender(<ReportDocument report={legacyReport} templateViews={projection} empty={null} />);
  expect(screen.getByRole('button', { name: 'quote: $12.00' })).toBeTruthy();
});

it('renders null as a dash and exposes malformed, missing, and failed computed references', async () => {
  const markdown = [
    '[No quote](perga://data/quote?fmt=number&tone=sign)',
    '[Malformed](perga://val/constructor)',
    '[Missing](perga://data/absent)',
    '[Total](perga://val/total)',
  ].join(' · ');
  const projection = templateViewsProjectionSchema.parse({
    data: { quote: null },
    diagnostics: [{ view: '$compute', message: 'A quote cannot be valued.' }],
  });
  render(<ProseBlock markdown={markdown} blockId={null} templateViews={projection} />);
  const noQuote = screen.getByRole('button', { name: 'No quote: —' });
  expect(noQuote.textContent).toBe('—');
  expect(noQuote.dataset.ncTone).toBe('neutral');

  for (const [label, message] of [
    ['Malformed', 'Invalid live value reference.'],
    ['Missing', 'Value not found at data:absent.'],
    ['Total', 'A quote cannot be valued.'],
  ]) {
    const trigger = screen.getByRole('button', { name: `${label}: unavailable` });
    expect(trigger.textContent).toBe(label);
    expect(trigger.dataset.ncTone).toBe('bad');
    await userEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: label });
    expect(within(dialog).getByText(message)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: label })).toBeNull(); });
  }
});

it('renders and refreshes a declarative table on an ordinary Track', () => {
  const report = readTrackReportPayload({
    blocks: [{
      id: 'portfolio', kind: 'widget', payload: {
        use: 'builtin:table', title: 'Positions', from: 'val:positions',
        columns: [
          { key: 'ticker', label: 'Ticker' },
          { key: 'pnl', label: 'PnL', align: 'right', format: 'percent:1', sign: 'always', tone: 'sign' },
        ],
        summary: { ticker: 'Total', pnl: { from: 'val:total', format: 'percent:1', sign: 'always', tone: 'sign' } },
      },
    }],
  });
  const initial = templateViewsProjectionSchema.parse({
    computed: { positions: [{ ticker: 'NVDA', pnl: 0.125 }, { ticker: 'AAPL', pnl: null }], total: 0.125 },
  });
  const { rerender } = render(<ReportDocument report={report} templateViews={initial} empty={null} />);
  const tableElement = screen.getByRole('table', { name: 'Positions' });
  expect(getComputedStyle(tableElement).fontVariantNumeric).toBe('tabular-nums');
  const table = within(tableElement);
  const position = within(table.getByRole('row', { name: 'NVDA +12.5%' }));
  expect(position.getByRole('cell', { name: '+12.5%' }).dataset.ncAlign).toBe('right');
  expect(table.getByRole('row', { name: 'AAPL —' })).toBeTruthy();
  expect(table.getByRole('row', { name: 'Total +12.5%' })).toBeTruthy();

  const latest = templateViewsProjectionSchema.parse({
    dataRev: 1, computed: { positions: [{ ticker: 'NVDA', pnl: -0.015 }], total: -0.015 },
  });
  rerender(<ReportDocument report={report} templateViews={latest} empty={null} />);
  expect(table.getByRole('row', { name: 'NVDA -1.5%' })).toBeTruthy();
  expect(table.getByRole('row', { name: 'Total -1.5%' })).toBeTruthy();

  const failed = templateViewsProjectionSchema.parse({ diagnostics: [{ view: '$compute', message: 'Projection failed.' }] });
  rerender(<ReportDocument report={report} templateViews={failed} empty={null} />);
  expect(screen.queryByRole('table', { name: 'Positions' })).toBeNull();
  expect(within(screen.getByRole('alert')).getByText('Projection failed.')).toBeTruthy();
});

it('opens Track links from declarative table cells and colors rich tags by tone', async () => {
  const onOpenLink = vi.fn();
  const report = readTrackReportPayload({
    blocks: [{
      id: 'portfolio', kind: 'widget', payload: {
        use: 'builtin:table', title: 'Positions', from: 'val:positions',
        columns: [
          { key: 'ticker', label: 'Ticker', markdown: true },
          { key: 'rating', label: 'Rating' },
        ],
      },
    }],
  });
  const projection = templateViewsProjectionSchema.parse({ computed: { positions: [{
    ticker: '[NVDA](perga://track/trk_nvda)', rating: { text: 'Undervalued', tag: 'Buy', tone: 'good' },
  }] } });
  render(<ReportDocument report={report} templateViews={projection} empty={null} onOpenLink={onOpenLink} />);

  const table = within(screen.getByRole('table', { name: 'Positions' }));
  await userEvent.click(table.getByRole('button', { name: 'NVDA' }));
  expect(onOpenLink).toHaveBeenCalledExactlyOnceWith({ trackId: 'trk_nvda', blockId: null });

  await expect.element(page.getByText('Buy', { exact: true })).toBeVisible();
  const tag = table.getByText('Buy', { exact: true });
  const tonedCell = tag.closest('[data-nc-tone="good"]');
  if (!(tonedCell instanceof HTMLElement)) throw new Error('Expected the Buy tag in a good-toned cell');
  expect(within(tonedCell).getByText('Undervalued')).toBeTruthy();
  expect(getComputedStyle(tag).color).toBe(getComputedStyle(tonedCell).color);
});

it('quotes the displayed computed value and fact as text from their report block', async () => {
  await page.viewport(1280, 800);
  const onQuoteSelection = vi.fn<(ref: ReportPergaRef) => void>();
  const report = readTrackReportPayload({ blocks: [{
    id: 'b_live', kind: 'prose',
    payload: { markdown: 'Total [minutes](perga://val/total) across [runs](perga://data/count) runs.' },
  }] });
  const projection = templateViewsProjectionSchema.parse({ data: { count: 2 }, computed: { total: 42 } });
  render(<ReportDocument report={report} templateViews={projection} empty={null} onQuoteSelection={onQuoteSelection} />);

  const paragraph = screen.getByRole('button', { name: 'minutes: 42' }).closest('p')!;
  expect(screen.getByRole('button', { name: 'runs: 2' })).toBeTruthy();
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  window.getSelection()?.addRange(range);
  fireEvent.mouseUp(paragraph);

  await userEvent.click(await screen.findByRole('button', { name: 'Comment' }));
  expect(onQuoteSelection).toHaveBeenCalledExactlyOnceWith({ kind: 'report', blockId: 'b_live', quote: 'Total 42 across 2 runs.' });
});
