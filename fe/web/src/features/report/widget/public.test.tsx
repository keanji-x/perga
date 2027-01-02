import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  templateViewsProjectionSchema,
  widgetBlockPayloadSchema,
  type TemplateViewsProjection,
} from '../../../../../core/domain/report-widget.ts';
import type { TrackReport } from '../../../../../core/domain/report.ts';
import { ReportDocument } from '../document/public.tsx';
import { ReportWidgetBlock } from './public.tsx';

afterEach(() => { cleanup(); });

describe('ReportWidgetBlock', () => {
  it('renders inline and keeps a live Sankey pin by directed edge across updates', () => {
    const nodes = [
      { id: 'a', label: 'Cloud' },
      { id: 'b', label: 'Revenue', emphasis: true },
      { id: 'c', label: 'Cost', emphasis: true, delta: '−5% YoY', note: 'Includes infrastructure' },
    ];
    const links = [{ source: 'a', target: 'b', value: 60 }, { source: 'b', target: 'c', value: 20 }];
    const data = { unit: '$B', nodes, links };
    const inline = widgetBlockPayloadSchema.parse({ use: 'builtin:sankey', title: 'Inline income', data });
    const live = widgetBlockPayloadSchema.parse({ use: 'builtin:sankey', title: 'Live income', from: 'val:income' });
    const draw = (flow: typeof data) => <>
      <ReportWidgetBlock payload={inline} renderText={String} />
      <ReportWidgetBlock payload={live} renderText={String} projection={templateViewsProjectionSchema.parse({
        computed: { income: flow },
      })} />
    </>;
    const { rerender } = render(draw(data));
    expect(within(screen.getByRole('region', { name: 'Inline income' })).getAllByRole('button')).toHaveLength(2);
    const chart = within(screen.getByRole('region', { name: 'Live income' }));
    const flow = (name: string) => chart.getByRole('button', { name });
    const defaultLedger = 'Cost · $20B · 33.3% · −5% YoY · Includes infrastructure';
    expect(chart.getByText(defaultLedger)).toBeTruthy();
    fireEvent.click(flow('Revenue → Cost · $20B'));
    expect(chart.queryByText(defaultLedger)).toBeNull();
    rerender(draw({ ...data, nodes: nodes.toReversed(), links: [{ ...links[1], value: 18 }, links[0]] }));
    expect(flow('Revenue → Cost · $18B').getAttribute('aria-pressed')).toBe('true');
    expect(flow('Cloud → Revenue · $60B').getAttribute('aria-pressed')).toBe('false');
    rerender(draw({ ...data, links: [links[0]] }));
    expect(chart.queryByRole('button', { name: 'Unpin' })).toBeNull();
    rerender(draw(data));
    expect(flow('Revenue → Cost · $20B').getAttribute('aria-pressed')).toBe('false');
    const ribbon = flow('Revenue → Cost · $20B');
    fireEvent.click(ribbon);
    const unpin = chart.getByRole('button', { name: 'Unpin' });
    unpin.focus();
    fireEvent.keyDown(unpin, { key: 'Escape' });
    expect(ribbon.getAttribute('aria-pressed')).toBe('false');
    expect(document.activeElement).toBe(ribbon);
  });

  it('renders inline, live-object, and projected-row tables together from their own inputs', () => {
    const columns = [{ key: 'value', label: 'Value' }];
    const inline = widgetBlockPayloadSchema.parse({
      use: 'builtin:table', title: 'Inline table', data: { columns, rows: [{ value: '42' }] },
    });
    const projected = widgetBlockPayloadSchema.parse({ use: 'builtin:table', title: 'Live object table', from: 'data:rows' });
    const bound = widgetBlockPayloadSchema.parse({ use: 'builtin:table', title: 'Bound table', from: 'val:rows', columns });
    const projection = templateViewsProjectionSchema.parse({
      data: { rows: { columns, rows: [{ value: '58', _meta: { source: 'flow:quote' } }], _meta: { source: 'flow:quote' } } },
      computed: { rows: [{ value: 73 }] },
    });
    const renderText = (value: string) => value;
    const { rerender } = render(<>
      <ReportWidgetBlock payload={inline} projection={{ status: 'loading' }} renderText={renderText} />
      <ReportWidgetBlock payload={projected} projection={{ status: 'loading' }} renderText={renderText} />
      <ReportWidgetBlock payload={bound} projection={{ status: 'loading' }} renderText={renderText} />
    </>);
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(screen.getAllByRole('status')).toHaveLength(2);

    rerender(<>
      <ReportWidgetBlock payload={inline} projection={projection} renderText={renderText} />
      <ReportWidgetBlock payload={projected} projection={projection} renderText={renderText} />
      <ReportWidgetBlock payload={bound} projection={projection} renderText={renderText} />
    </>);
    for (const [name, value] of [['Inline table', '42'], ['Live object table', '58'], ['Bound table', '73']]) {
      expect(within(screen.getByRole('table', { name })).getByRole('cell', { name: value })).toBeTruthy();
    }
  });

  it('renders inline metrics before a pending or failed template projection', () => {
    const payload = widgetBlockPayloadSchema.parse({
      use: 'builtin:metrics',
      data: {
        title: 'Service health',
        summary: '**Release** health',
        items: [
          { label: 'Latency', value: '42 ms', delta: '−8 ms', tone: 'good', note: 'Past 24 hours', sparkline: [50, 44, 42] },
          { label: 'Failed jobs', value: '6', delta: '+3', tone: 'bad' },
        ],
      },
    });
    const { rerender } = render(
      <ReportWidgetBlock
        payload={payload}
        projection={undefined}
        renderText={(text) => text}
        renderMarkdown={(text) => <div data-markdown>{text}</div>}
      />,
    );
    expect(screen.getByRole('region', { name: 'Service health' })).toBeTruthy();
    expect(screen.getByText('**Release** health').hasAttribute('data-markdown')).toBe(true);
    expect(screen.getByText('42 ms')).toBeTruthy();
    expect(screen.getByText('−8 ms').dataset.ncTone).toBe('good');
    expect(screen.getByText('+3').dataset.ncTone).toBe('bad');
    expect(screen.getByText('Past 24 hours')).toBeTruthy();
    const sparkline = screen.getByRole('region').querySelector('svg');
    expect(sparkline?.getAttribute('aria-hidden')).toBe('true');
    expect(sparkline?.querySelector('polyline')?.getAttribute('points')).toBe('1.00,1.00 36.00,13.00 71.00,17.00');

    for (const projection of [{ status: 'loading' }, { status: 'error', message: 'offline' }] as const) {
      rerender(<ReportWidgetBlock payload={payload} projection={projection} renderText={(text) => text} />);
      expect(screen.getByText('42 ms')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
    }
  });

  it('selects coincident scale ticks on click or focus with an independent current pin', () => {
    const payload = widgetBlockPayloadSchema.parse({
      use: 'builtin:scale',
      data: {
        title: 'Latency targets',
        unit: 'ms',
        current: { value: 50, label: 'Measured', display: 'Now 50 ms' },
        points: [
          { value: 50, label: 'Budget', display: 'Budget 50 ms', note: 'Tight headroom' },
          { value: 50, label: 'SLO', display: 'SLO 50 ms', note: 'Production target', emphasis: true, tone: 'warn' },
        ],
      },
    });
    render(<ReportWidgetBlock payload={payload} renderText={(text) => text} />);

    const scale = screen.getByRole('region', { name: 'Latency targets' });
    const annotation = scale.querySelector('[aria-live="polite"]');
    const budget = within(scale).getByRole('button', { name: 'Budget · Budget 50 ms' });
    const slo = within(scale).getByRole('button', { name: 'SLO · SLO 50 ms' });
    expect(within(scale).getByText('Now 50 ms')).toBeTruthy();
    expect(within(scale).getByText('Measured')).toBeTruthy();
    expect(within(scale).getByText('Budget 50 ms')).toBeTruthy();
    expect(within(scale).getAllByText('SLO 50 ms')).toHaveLength(2);
    expect(slo.getAttribute('aria-pressed')).toBe('true');
    expect(slo.dataset.ncTone).toBe('warn');
    expect(annotation?.textContent).toBe('SLO · SLO 50 ms · Production target');

    fireEvent.click(budget);
    expect(budget.getAttribute('aria-pressed')).toBe('true');
    expect(slo.getAttribute('aria-pressed')).toBe('false');
    expect(annotation?.textContent).toBe('Budget · Budget 50 ms · Tight headroom');
    fireEvent.focus(slo);
    expect(slo.getAttribute('aria-pressed')).toBe('true');
    expect(annotation?.textContent).toContain('Production target');
  });

  it('renders inline tables with meters and inline lists without a template', () => {
    const table = widgetBlockPayloadSchema.parse({
      use: 'builtin:table',
      data: {
        title: 'CI progress',
        columns: [{ key: 'coverage', label: 'Coverage' }],
        rows: [{ coverage: { text: '83.4%', meter: 0.834, tone: 'accent' } }, { coverage: { text: '0%', meter: 0 } }],
      },
    });
    const list = widgetBlockPayloadSchema.parse({
      use: 'builtin:list',
      data: { items: [{ id: 'build', title: 'Build complete', status: 'done' }] },
    });
    render(
      <>
        <ReportWidgetBlock payload={table} renderText={(text) => text} />
        <ReportWidgetBlock payload={list} renderText={(text) => text} />
      </>,
    );
    const cells = within(screen.getByRole('table', { name: 'CI progress' })).getAllByRole('cell');
    expect(cells.map((cell) => cell.querySelector<HTMLElement>('[aria-hidden="true"] > span')?.style.inlineSize))
      .toEqual(['83%', '0%']);
    expect(screen.getByText('Build complete')).toBeTruthy();
  });

  it('renders both new primitives from template projections and reports invalid data', () => {
    const projection: TemplateViewsProjection = {
      templateId: 'demo',
      computed: {
        metrics: { items: [{ label: 'Success', value: '99%' }] },
        scale: { points: [{ value: 30 }, { value: 50, label: 'Limit', note: 'SLO' }] },
      },
      widgets: {},
      diagnostics: [],
      dataRev: 1,
      computeRev: 0,
      flowRev: 0,
    };
    const { rerender } = render(
      <>
        <ReportWidgetBlock payload={{ use: 'builtin:metrics', from: 'val:metrics' }} projection={projection} renderText={(text) => text} />
        <ReportWidgetBlock payload={{ use: 'builtin:scale', from: 'val:scale' }} projection={projection} renderText={(text) => text} />
      </>,
    );
    expect(screen.getByText('99%')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Limit · 50' }).getAttribute('aria-pressed')).toBe('true');

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:scale', from: 'val:scale' }}
        projection={{ ...projection, computed: { scale: { points: [] } } }}
        renderText={(text) => text}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Widget contract validation failed: builtin:scale (val:scale)');
    expect(screen.getByRole('alert').textContent).toContain('points');
  });

  it('renders builtin:list and builtin:table natively from projected views', () => {
    const evidence = 'x'.repeat(2049);
    const projection: TemplateViewsProjection = {
      templateId: 'demo',
      computed: {
        chronicleView: {
          summary: '交付记录',
          groups: ['进行中', '已完成'],
          items: [
            { id: 'design', title: '设计', group: '已完成', status: 'done', summary: '完成架构设计' },
            {
              id: 'impl', title: '实现', group: '进行中', status: 'running', summary: '正在编码',
              subtitle: '本周交付', badge: '复核中', tone: 'accent', meta: 'Reviewer', sessionId: 'ses_review',
              note: '等候验收', checks: [{ label: 'Build', status: 'pass' }],
              table: { title: 'Review evidence', columns: [{ key: 'result', label: 'Result' }], rows: [{ result: evidence }] },
            },
          ],
        },
        krView: {
          title: 'Service latency',
          summary: 'Latency by release',
          columns: [
            { key: 'result', label: 'Service' },
            { key: 'current', label: 'Current', align: 'right' },
            { key: 'target', label: 'Target', align: 'center' },
            { key: 'updatedAt', label: 'Updated' },
          ],
          rows: [{
            result: { code: 'KR1', text: '**P95 latency**', markdown: true, tag: 'CI' },
            current: { text: '7.2 min', tone: 'good', check: true },
            updatedAt: '11-21 09:00',
          }],
        },
      },
      widgets: {},
      dataRev: 0,
      computeRev: 0,
      flowRev: 0,
      diagnostics: [],
    };

    const onOpenWorker = vi.fn();
    const { rerender } = render(
      <ReportWidgetBlock
        payload={{ use: 'builtin:list', from: 'val:chronicleView' }}
        projection={projection}
        renderText={(text) => <span>{text}</span>}
        onOpenWorker={onOpenWorker}
      />,
    );
    expect(screen.getByText('交付记录')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 4 }).map((heading) => heading.textContent)).toEqual(['进行中', '已完成']);
    expect(screen.getByText('设计')).toBeTruthy();
    expect(screen.getByText('正在编码')).toBeTruthy();
    expect(screen.getByText('本周交付')).toBeTruthy();
    expect(screen.getByText('复核中').dataset.ncTone).toBe('accent');
    expect(screen.getByText('等候验收')).toBeTruthy();
    expect(screen.getByText('Build')).toBeTruthy();
    expect(within(screen.getByRole('table', { name: 'Review evidence' })).getByText(evidence)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer' }));
    expect(onOpenWorker).toHaveBeenCalledWith('ses_review');

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:table', from: 'val:krView' }}
        projection={projection}
        renderText={(text) => <span>{text}</span>}
        renderMarkdown={(markdown) => <p data-markdown>{markdown}</p>}
      />,
    );
    const table = within(screen.getByRole('table', { name: 'Service latency' }));
    expect(screen.getByText('Latency by release').hasAttribute('data-markdown')).toBe(true);
    expect(table.getAllByRole('columnheader').map((header) => header.textContent))
      .toEqual(['Service', 'Current', 'Target', 'Updated']);
    expect(table.getByText('KR1').tagName).toBe('CODE');
    expect(table.getByText('CI')).toBeTruthy();
    expect(table.getByText('**P95 latency**').hasAttribute('data-markdown')).toBe(true);
    expect(table.getByText('11-21 09:00')).toBeTruthy();
    expect(table.getByRole('img', { name: 'Passed' })).toBeTruthy();
    expect(table.getByText('7.2 min').closest('td')?.dataset.ncAlign).toBe('right');
    expect(table.getByRole('cell', { name: '—' }).dataset.ncAlign).toBe('center');
  });

  it('gives untitled embedded list tables an accessible name', () => {
    const payload = widgetBlockPayloadSchema.parse({
      use: 'builtin:list',
      data: {
        items: [{
          id: 'blank-title',
          title: 'Blank table title fallback',
          status: 'running',
          table: { title: '   ', columns: [{ key: 'k', label: 'K' }], rows: [{ k: 'V' }] },
        }],
      },
    });
    render(<ReportWidgetBlock payload={payload} renderText={(text) => text} />);
    expect(within(screen.getByRole('table', { name: 'Blank table title fallback' })).getByText('V')).toBeTruthy();
  });

  it('mounts seamless HTML graphic widget with sandbox="allow-scripts" and handles resize + whitelisted intents', () => {
    const onOpenFile = vi.fn();
    const onOpenWorker = vi.fn();
    const projection: TemplateViewsProjection = {
      templateId: 'equity-research',
      computed: {
        valuationAxis: { current: { value: 137.5, display: '$137.50' }, points: [{ value: 172, display: '$172', note: 'base' }] },
      },
      widgets: {
        './widgets/range-axis.html': '<!doctype html><html><body>axis</body></html>',
      },
      dataRev: 0,
      computeRev: 0,
      flowRev: 0,
      diagnostics: [],
    };

    render(
      <ReportWidgetBlock
        payload={{ use: './widgets/range-axis.html', from: 'val:valuationAxis', chrome: 'seamless' }}
        projection={projection}
        renderText={(text) => <span>{text}</span>}
        onOpenFile={onOpenFile}
        onOpenWorker={onOpenWorker}
      />,
    );

    const iframe = screen.getByTitle<HTMLIFrameElement>('valuationAxis');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');

    // Simulate resize + valid open_file + valid open_session from iframe window
    fireEvent(window, new MessageEvent('message', {
      source: iframe.contentWindow,
      data: { type: 'perga:resize', height: 186 },
    }));
    expect(iframe.style.blockSize).toBe('186px');

    fireEvent(window, new MessageEvent('message', {
      source: iframe.contentWindow,
      data: { type: 'perga:intent', kind: 'open_file', path: 'research-notes.md' },
    }));
    for (const path of ['../notes.md', '/tmp/notes.md', 'draft:notes.txt', 'draft\\notes.txt', 'bad\0path']) {
      fireEvent(window, new MessageEvent('message', {
        source: iframe.contentWindow,
        data: { type: 'perga:intent', kind: 'open_file', path },
      }));
    }
    fireEvent(window, new MessageEvent('message', {
      source: window,
      data: { type: 'perga:intent', kind: 'open_file', path: 'spoofed-source.md' },
    }));
    fireEvent(window, new MessageEvent('message', {
      source: iframe.contentWindow,
      data: { type: 'perga:intent', kind: 'open_session', sessionId: 'ses_research_1' },
    }));

    expect(onOpenFile.mock.calls).toEqual([
      [{ path: 'research-notes.md' }], [{ path: '../notes.md' }], [{ path: '/tmp/notes.md' }],
      [{ path: 'draft:notes.txt' }], [{ path: 'draft\\notes.txt' }],
    ]);
    expect(onOpenWorker).toHaveBeenCalledWith('ses_research_1');
  });

  it('opens only HTTP(S) URLs and well-formed Track IDs from the widget frame', () => {
    const onOpenTrack = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      render(
        <ReportWidgetBlock
          payload={{ use: './widgets/widget.html', from: 'val:test' }}
          projection={{ templateId: 'demo', computed: { test: {} }, widgets: { './widgets/widget.html': '<p>Widget</p>' },
            dataRev: 0, computeRev: 0, flowRev: 0, diagnostics: [] }}
          renderText={(text) => text}
          onOpenTrack={onOpenTrack}
        />,
      );
      const frame = screen.getByTitle<HTMLIFrameElement>('test');
      const send = (intent: Record<string, string>, source: Window | null = frame.contentWindow) => {
        fireEvent(window, new MessageEvent('message', { source, data: { type: 'perga:intent', ...intent } }));
      };
      send({ kind: 'open_url', url: 'https://example.com' });
      send({ kind: 'open_url', url: 'http://example.com/docs' });
      for (const url of ['javascript:alert(1)', 'file:///readme', '/relative', '//example.com']) {
        send({ kind: 'open_url', url });
      }
      send({ kind: 'open_url', url: 'https://example.com/spoofed' }, window);
      expect(open.mock.calls).toEqual([
        ['https://example.com/', '_blank', 'noopener,noreferrer'],
        ['http://example.com/docs', '_blank', 'noopener,noreferrer'],
      ]);

      send({ kind: 'open_track', trackId: 'trk_abc-123_X' });
      for (const trackId of ['trk_', 'ses_wrong', 'trk_invalid/path', ' trk_abc']) {
        send({ kind: 'open_track', trackId });
      }
      send({ kind: 'open_track', trackId: 'trk_spoofed' }, window);
      expect(onOpenTrack.mock.calls).toEqual([['trk_abc-123_X']]);
    } finally {
      open.mockRestore();
    }
  });

  it('sends the widget host surface and refreshes only changed themes on resize', () => {
    render(
      <ReportWidgetBlock
        payload={{ use: './widgets/widget.html', from: 'data:test' }}
        projection={{ templateId: 'demo', data: { test: { _meta: { source: 'flow' }, items: [{ value: 42, _meta: { source: 'flow' } }] } }, widgets: { './widgets/widget.html': '<p>Widget</p>' },
          dataRev: 0, computeRev: 0, flowRev: 0, diagnostics: [] }}
        renderText={(text) => text}
      />,
    );
    const frame = screen.getByTitle<HTMLIFrameElement>('test');
    const host = frame.parentElement!;
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage');
    const expectTheme = (bg: string, paper: string) => {
      expect(messages.mock.calls[0]).toMatchObject([{
        type: 'perga:theme',
        tokens: { bg, paper, surface: paper },
      }, '*']);
    };

    // Set computed tokens directly on the widget host because jsdom does not inherit custom properties.
    host.style.setProperty('--report-surface', '#eee');
    host.style.setProperty('--paper', '#fff');
    host.style.setProperty('--bg', '#ddd');
    fireEvent.load(frame);
    expectTheme('#eee', '#fff');
    messages.mockClear();

    fireEvent(window, new Event('resize'));
    expect(messages).not.toHaveBeenCalled();

    host.style.removeProperty('--report-surface');
    fireEvent(window, new Event('resize'));
    expectTheme('#fff', '#fff');
    expect(messages).toHaveBeenCalledTimes(1);
    messages.mockClear();

    host.style.removeProperty('--paper');
    fireEvent(window, new Event('resize'));
    expectTheme('#ddd', '#ddd');
    expect(messages).toHaveBeenCalledTimes(1);
    messages.mockClear();

    // The loaded document can request the current theme again even when it has not changed.
    fireEvent(window, new MessageEvent('message', {
      source: frame.contentWindow,
      data: { type: 'perga:ready' },
    }));
    expectTheme('#ddd', '#ddd');
    expect(messages).toHaveBeenCalledWith({ type: 'perga:data', data: { items: [{ value: 42 }] } }, '*');
  });

  it.each([
    { from: 'val:test', preservesMetadata: true },
    { from: 'ref:market/test', preservesMetadata: false },
  ])('sends HTML widget data from $from with root-appropriate metadata', ({ from, preservesMetadata }) => {
    const data = { _meta: { label: 'Widget metadata' }, items: [{ value: 42, _meta: { label: 'Item metadata' } }] };
    const projection = templateViewsProjectionSchema.parse({
      computed: { test: data },
      refs: { market: { test: data } },
      mounts: [{ name: 'market', sourceTrackId: 'trk_source', source: 'data', status: 'ready', sourceClosed: false }],
      widgets: { './widgets/widget.html': '<p>Widget</p>' },
    });
    render(<ReportWidgetBlock
      payload={{ use: './widgets/widget.html', from, title: 'Metadata widget' }}
      projection={projection}
      renderText={(text) => text}
    />);
    const frame = screen.getByTitle<HTMLIFrameElement>('Metadata widget');
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage');
    fireEvent.load(frame);
    expect(messages).toHaveBeenCalledWith({ type: 'perga:data', data: preservesMetadata ? data : { items: [{ value: 42 }] } }, '*');
  });

  it('renders empty builtin:list gracefully and surfaces schema/loading/error states', () => {
    const emptyProjection: TemplateViewsProjection = {
      templateId: 'equity-research',
      computed: {
        chronicle: { items: [] },
        emptyLedger: { columns: [{ key: 'cost', label: 'Cost' }], rows: [] },
        badLedger: { columns: [{ key: 'cost', label: 123 }], rows: [] },
        badChronicle: { items: [{ id: 'bad', title: 'Broken', status: 'unknown' }] },
      },
      widgets: {},
      dataRev: 4,
      computeRev: 0,
      flowRev: 0,
      diagnostics: [{ view: '$template_compute', message: 'boom' }],
    };

    const { rerender } = render(
      <ReportWidgetBlock
        payload={{ use: 'builtin:list', from: 'val:chronicle', title: '事件跟踪' }}
        projection={{ status: 'ready', projection: emptyProjection }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByText('No items yet.')).toBeTruthy();

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:table', from: 'val:emptyLedger' }}
        projection={{ status: 'ready', projection: emptyProjection }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByText('No rows to display.')).toBeTruthy();

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:table', from: 'val:badLedger' }}
        projection={{ status: 'ready', projection: emptyProjection }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Widget contract validation failed: builtin:table');
    expect(screen.getByRole('alert').textContent).toContain('columns.0.label');

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:list', from: 'val:badChronicle' }}
        projection={emptyProjection}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('Widget contract validation failed: builtin:list');
    expect(screen.getByRole('alert').textContent).toContain('items.0.status');

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:list', from: 'val:brokenView' }}
        projection={{ status: 'ready', projection: emptyProjection }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('boom');

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:list', from: 'val:chronicle' }}
        projection={{ status: 'error', message: '网络异常' }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('网络异常');
  });

  it('dispatches builtin:flow widget from projection.flow and handles empty flow cleanly', () => {
    const projection: TemplateViewsProjection = {
      templateId: '',

      widgets: {},
      dataRev: 0,
      computeRev: 0,
      flowRev: 2,
      flow: {
        rev: 2,
        nodes: [
          {
            id: 'build',
            title: '编译与单测',
            source: 'agent',
            whenKind: 'immediate',
            after: [],
            doKind: 'run',
            repeat: false,
            canceled: false,
            status: 'running',
            outcome: 'none',
            runCount: 1,
            firedCount: 0,
            waitingOn: [],
            gates: [],
          },
        ],
        archived: [],
      },
      diagnostics: [{ view: '$template_compute', message: 'Unrelated template compute failure' }],
    };

    const { rerender } = render(
      <ReportWidgetBlock
        payload={{ use: 'builtin:flow', title: '交付流水线' }}
        projection={{ status: 'ready', projection }}
        renderText={(text) => <span>{text}</span>}
      />,
    );

    expect(screen.getByRole('region', { name: '交付流水线' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '取消节点' })).toBeNull();

    rerender(
      <ReportWidgetBlock
        payload={{ use: 'builtin:flow', title: '空流程' }}
        projection={{ status: 'ready', projection: { ...projection, flow: { rev: 2, nodes: [], archived: [] } } }}
        renderText={(text) => <span>{text}</span>}
      />,
    );
    expect(screen.getByRole('note').textContent).toContain('No active or archived flow steps yet.');
  });

  it.each(['Target', '目标', 'Executive summary'])('renders auto-flow before the first block titled %s and respects an authored Flow position', (heading) => {
    const projection: TemplateViewsProjection = {
      templateId: '',

      widgets: {},
      dataRev: 0,
      computeRev: 0,
      flowRev: 1,
      flow: {
        rev: 1,
        nodes: [
          {
            id: 'step-1',
            title: '零配置自动调度步骤',
            source: 'agent',
            whenKind: 'immediate',
            after: [],
            doKind: 'run',
            repeat: false,
            canceled: false,
            status: 'running',
            outcome: 'none',
            runCount: 1,
            firedCount: 0,
            waitingOn: [],
            gates: [],
          },
        ],
        archived: [],
      },
      diagnostics: [{ view: '$template_compute', message: 'Unrelated template compute failure' }],
    };

    const templateLessReport: TrackReport = {
      pinnedMarkdown: '', pinnedRev: 0,
      summary: '',
      body: '',
      blocks: [
        { id: 'b_target', kind: 'prose', payload: { markdown: `# ${heading}\n\nShip Unified Track Flow.` } },
        { id: 'b_notes', kind: 'prose', payload: { markdown: '# Notes\n\nDetails below.' } },
      ],
    };

    const { container, rerender } = render(
      <ReportDocument
        report={templateLessReport}
        empty={<p>Empty</p>}
        templateViews={{ status: 'ready', projection }}
      />,
    );

    const autoFlow = screen.getByRole('region', { name: 'Flow' });
    const topSlot = container.querySelector('[data-nc-report] > [data-nc-auto-flow]');
    expect(topSlot?.contains(autoFlow)).toBe(true);
    expect(topSlot?.nextElementSibling?.contains(screen.getByRole('heading', { name: heading }))).toBe(true);

    const explicitFlowReport: TrackReport = {
      pinnedMarkdown: '', pinnedRev: 0,
      summary: '',
      body: '',
      blocks: [
        { id: 'b_target', kind: 'prose', payload: { markdown: '# Target\n\nExplicit flow.' } },
        { id: 'b_flow', kind: 'widget', payload: { use: 'builtin:flow', title: '显式流程' } },
        { id: 'b_notes', kind: 'prose', payload: { markdown: '# Notes\n\nDetails below.' } },
      ],
    };

    rerender(
      <ReportDocument
        report={explicitFlowReport}
        empty={<p>Empty</p>}
        templateViews={{ status: 'ready', projection }}
      />,
    );

    expect(container.querySelector('[data-nc-auto-flow]')).toBeNull();
    const explicitFlow = screen.getByRole('region', { name: '显式流程' });
    expect(screen.getByRole('heading', { name: 'Target' }).compareDocumentPosition(explicitFlow))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(explicitFlow.compareDocumentPosition(screen.getByRole('heading', { name: 'Notes' })))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});
