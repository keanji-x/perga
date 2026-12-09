import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { readTrackReportPayload } from '../../../../../core/domain/report.ts';
import '../../../styles/entry.css';
import { ReportDocument } from '../document/public.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function luminance(color: string) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, component => {
    const channel = component / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

it.each([['light', 1280], ['dark', 1280], ['dark', 390]] as const)(
  'renders and pins the income flow in %s at %d px', async (theme, viewport) => {
    await page.viewport(viewport, 844);
    const errors = vi.spyOn(console, 'error');
    const nodes = [
      ['cloud', 'Cloud'], ['hardware', 'Hardware'], ['software', 'Software'], ['other', 'Other'],
      ['revenue', 'Revenue', 'accent'], ['gross', 'Gross Profit', 'accent'], ['cogs', 'COGS', 'warn'],
      ['operating', 'Operating Profit', 'accent'], ['rd', 'R&D', 'warn'], ['sga', 'SG&A', 'warn'],
      ['net', 'Net Profit', 'accent'], ['tax', 'Tax', 'warn'],
    ].map(([id, label, tone]) => ({ id, label, tone, emphasis: tone === 'accent' }));
    const links = [
      ['cloud', 'revenue', 35.6], ['hardware', 'revenue', 12.4], ['software', 'revenue', 8.2], ['other', 'revenue', 3.8],
      ['revenue', 'gross', 41.4], ['revenue', 'cogs', 18.6], ['gross', 'operating', 27.6],
      ['gross', 'rd', 8.4], ['gross', 'sga', 5.4], ['operating', 'net', 23.1], ['operating', 'tax', 4.5],
    ].map(([source, target, value]) => ({ source, target, value }));
    const report = readTrackReportPayload({ blocks: [{
      id: 'income', kind: 'widget', payload: {
        use: 'builtin:sankey', data: { title: 'Quarterly income flow', unit: '$B', nodes, links },
      },
    }] });
    const { container } = render(<div data-theme={theme} style={{ background: 'var(--paper)' }}>
      <ReportDocument report={report} empty={null} />
    </div>);
    const chart = page.getByRole('region', { name: 'Quarterly income flow' });
    const scroller = await chart.getByRole('group', { name: 'Flow chart' }).findElement() as HTMLElement;
    const nodeLabels = Array.from(scroller.querySelectorAll<HTMLElement>('[data-nc-side]'));
    const labelBounds = nodeLabels.map(node => node.getBoundingClientRect());
    const bars = Array.from(scroller.querySelectorAll('svg rect'), bar => bar.getBoundingClientRect());
    const scrollStart = scroller.getBoundingClientRect().left - scroller.scrollLeft;
    expect(nodeLabels).toHaveLength(nodes.length);
    expect(bars).toHaveLength(nodes.length);
    const paper = luminance(getComputedStyle(container.firstElementChild!).backgroundColor);
    for (const [index, node] of nodeLabels.entries()) {
      const bounds = labelBounds[index];
      expect(bounds.left - scrollStart, node.title).toBeGreaterThanOrEqual(0);
      expect(bounds.right - scrollStart, node.title).toBeLessThanOrEqual(scroller.scrollWidth);
      expect(overlaps(bounds, bars[index]), node.title).toBe(false);
      expect(labelBounds.slice(index + 1).some(other => overlaps(bounds, other)), node.title).toBe(false);
      for (const row of Array.from(node.children)) expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      const amount = luminance(getComputedStyle(node.querySelector('strong')!).color);
      expect((Math.max(paper, amount) + 0.05) / (Math.min(paper, amount) + 0.05)).toBeGreaterThanOrEqual(4.5);
      expect(getComputedStyle(node).backgroundColor).toBe('rgba(0, 0, 0, 0)');
    }
    expect(nodeLabels.find(node => node.textContent?.startsWith('Revenue'))?.textContent).toBe('Revenue$60B');
    if (viewport === 1280) expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
    if (viewport === 390) {
      expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
      scroller.scrollLeft = scroller.scrollWidth;
      expect(scroller.scrollLeft).toBeGreaterThan(0);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport);
      scroller.scrollLeft = 0;
    }
    const cloud = chart.getByRole('button', { name: 'Cloud → Revenue · $35.6B' });
    const hardware = chart.getByRole('button', { name: 'Hardware → Revenue · $12.4B' });
    const cloudPath = await cloud.findElement() as SVGElement;
    expect(getComputedStyle(cloudPath).opacity).toBe('0.34');
    cloudPath.focus();
    await expect.element(hardware).toHaveAttribute('data-nc-flow-state', 'dimmed');
    await userEvent.keyboard('{Enter}');
    await expect.element(cloud).toHaveAttribute('aria-pressed', 'true');
    await userEvent.keyboard('{Escape}');
    await expect.element(cloud).toHaveAttribute('aria-pressed', 'false');
    await userEvent.keyboard(' ');
    await chart.getByRole('button', { name: 'Unpin' }).click();
    await expect.element(cloud).toHaveAttribute('aria-pressed', 'false');
    expect(errors).not.toHaveBeenCalled();
  },
);
