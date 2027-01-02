// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReportFileLinkTarget } from '../../../../../core/domain/report-file.ts';
import type { ReportSourceLinkTarget } from '../../../../../core/domain/report-source.ts';
import { readTrackReportPayload, type ReportBlock, type TrackReport } from '../../../../../core/domain/report.ts';
import { reportSourcePosition } from '../source/placement.ts';
import { SOURCE_PANEL_COPY } from '../source/public.tsx';
import { PreparedProseBlock, ReportDocument, ReportTextLink } from './public.tsx';
import { prepareReportDocument } from './preparation.ts';

afterEach(cleanup);

const EMPTY = <p>Nothing yet.</p>;

/** A v1 report: flat body, no blocks and therefore no anchors. */
function flat(body: string): TrackReport {
  return { pinnedMarkdown: '', pinnedRev: 0, summary: '', body, blocks: null };
}

function blocked(...blocks: ReportBlock[]): TrackReport {
  return { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks };
}

function prose(id: string, markdown: string): ReportBlock {
  return { id, kind: 'prose', payload: { markdown } };
}

describe('ReportDocument', () => {
  it('opens the complete Chinese inline-code file path while leaving directories literal', () => {
    const openFile = vi.fn();
    render(<ReportDocument report={flat('`tasks/green_shared/deliverables/productlist_pl_tianji1116/`，交付 md `_local/2026-11-17/交付-productlist-pl_tianji1116.md`，飞书 delivery 已发。')}
      fileRoot="/repo" onOpenFileLink={openFile} empty={EMPTY} />);
    expect(screen.queryByRole('button', { name: 'tasks/green_shared/deliverables/productlist_pl_tianji1116/' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '_local/2026-11-17/交付-productlist-pl_tianji1116.md' }));
    expect(openFile).toHaveBeenCalledWith({ path: '_local/2026-11-17/交付-productlist-pl_tianji1116.md' });
  });

  it('renders the empty state when there is no report', () => {
    render(<ReportDocument report={null} empty={EMPTY} />);
    expect(screen.getByText('Nothing yet.')).toBeTruthy();
  });

  it('renders a summary-only legacy report instead of the empty state', () => {
    render(<ReportDocument
      report={{ pinnedMarkdown: '', pinnedRev: 0, summary: 'Agent finished the migration.', body: '', blocks: null }}
      empty={EMPTY}
    />);
    expect(screen.getByText('Agent finished the migration.')).toBeTruthy();
    expect(screen.queryByText('Nothing yet.')).toBeNull();
  });

  it('renders H1 as a section heading below the page title, never as an h1', () => {
    const { container } = render(<ReportDocument report={flat('# Goal\n\nBody text.')} empty={EMPTY} />);
    expect(container.querySelectorAll('h1').length).toBe(0);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Goal');
  });

  it('renders a tight list item inline, so its text sits on the marker line', () => {
    const { container } = render(<ReportDocument report={flat('- one\n- two')} empty={EMPTY} />);
    const items = container.querySelectorAll('li');
    expect(items.length).toBe(2);
    expect(items[0]?.querySelector('p')).toBeNull();
    expect(items[0]?.textContent).toBe('one');
  });

  it('keeps a task item checkbox disabled, because this surface does not write back', () => {
    render(<ReportDocument report={flat('- [x] done\n- [ ] open')} empty={EMPTY} />);
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.length).toBe(2);
    expect(boxes.every((box) => (box as HTMLInputElement).disabled)).toBe(true);
    expect((boxes[0] as HTMLInputElement).checked).toBe(true);
    expect((boxes[1] as HTMLInputElement).checked).toBe(false);
  });

  describe('INV-A11Y-061 — a report emits no native link', () => {
    it('keeps a link label and drops its destination', () => {
      const { container } = render(
        <ReportDocument report={flat('See [the planner](https://example.com/planner) for details.')} empty={EMPTY} />,
      );
      expect(container.querySelectorAll('a').length).toBe(0);
      expect(container.textContent).toContain('the planner');
      expect(container.innerHTML).not.toContain('example.com');
    });

    it('renders an image as its alt text and never requests the source', () => {
      const { container } = render(
        <ReportDocument report={flat('![a diagram](https://example.com/x.png)')} empty={EMPTY} />,
      );
      expect(container.querySelectorAll('img').length).toBe(0);
      expect(container.textContent).toContain('a diagram');
      expect(container.innerHTML).not.toContain('example.com');
    });

    it('routes a perga:// citation through a button and a callback, not an anchor', () => {
      const onOpenLink = vi.fn();
      const { container } = render(
        <ReportDocument
          report={flat('See [the model](perga://track/w-2#b-3).')}
          empty={EMPTY}
          onOpenLink={onOpenLink}
        />,
      );
      expect(container.querySelectorAll('a').length).toBe(0);
      screen.getByRole('button', { name: 'the model' }).click();
      expect(onOpenLink).toHaveBeenCalledWith({ trackId: 'w-2', blockId: 'b-3' });
    });

    it('routes a workspace-relative file through a button and a typed callback', () => {
      const onOpenFileLink = vi.fn<(target: ReportFileLinkTarget) => void>();
      const { container } = render(
        <ReportDocument
          report={flat('Inspect [the transport](./fe/web/src/app/providers/transport.ts).')}
          empty={EMPTY}
          onOpenFileLink={onOpenFileLink}
          fileRoot="/repo"
        />,
      );
      expect(container.querySelectorAll('a').length).toBe(0);
      screen.getByRole('button', { name: 'the transport' }).click();
      expect(onOpenFileLink).toHaveBeenCalledWith({ path: 'fe/web/src/app/providers/transport.ts' });
    });

    it('opens relative parents and absolute paths with their locations', () => {
      const onOpenFileLink = vi.fn<(target: ReportFileLinkTarget) => void>();
      render(<ReportDocument
        report={flat('[inside](/repo/src/main.rs:12) · [outside](/tmp/notes#L3-L5) · [parent](../manual.txt)')}
        empty={EMPTY}
        onOpenFileLink={onOpenFileLink}
        fileRoot="/repo"
      />);
      for (const name of ['inside', 'outside', 'parent']) screen.getByRole('button', { name }).click();
      expect(onOpenFileLink.mock.calls.map(([target]) => target)).toEqual([
        { path: 'src/main.rs', line: 12 },
        { path: '/tmp/notes', line: 3, endLine: 5 },
        { path: '../manual.txt' },
      ]);
    });

    it('resolves links relative to the Markdown file being rendered', () => {
      const onOpenFileLink = vi.fn<(target: ReportFileLinkTarget) => void>();
      render(<ReportDocument
        report={flat('[sibling](./spec.md) and [parent](../README.md).')}
        empty={EMPTY}
        onOpenFileLink={onOpenFileLink}
        fileRoot="/repo"
        fileBasePath="docs"
      />);
      screen.getByRole('button', { name: 'sibling' }).click();
      screen.getByRole('button', { name: 'parent' }).click();
      expect(onOpenFileLink.mock.calls.map(([target]) => target)).toEqual([
        { path: 'docs/spec.md' }, { path: 'docs/../README.md' },
      ]);
    });

    it('routes a source citation through a button and a typed callback, never an anchor', () => {
      const onOpenSourceLink = vi.fn<(target: ReportSourceLinkTarget) => void>();
      const { container } = render(
        <ReportDocument
          report={flat('据 [Mikko 日志](perga://source/src_2c9e0a1b#q1) 与 [年报](perga://source/src_0badf00d)。')}
          empty={EMPTY}
          onOpenSourceLink={onOpenSourceLink}
        />,
      );
      expect(container.querySelectorAll('a').length).toBe(0);
      expect(container.innerHTML).not.toContain('perga://source');
      screen.getByRole('button', { name: 'Mikko 日志' }).click();
      screen.getByRole('button', { name: '年报' }).click();
      expect(onOpenSourceLink.mock.calls.map(([target]) => target)).toEqual([
        { destination: 'perga://source/src_2c9e0a1b#q1', sourceId: 'src_2c9e0a1b', quoteId: 'q1' },
        { destination: 'perga://source/src_0badf00d', sourceId: 'src_0badf00d', quoteId: null },
      ]);
      expect(container.querySelectorAll('[data-nc-report-source-link]').length).toBe(2);
    });

    it('keeps a malformed source citation clickable so the panel can say it is missing', () => {
      const onOpenSourceLink = vi.fn<(target: ReportSourceLinkTarget) => void>();
      render(
        <ReportDocument
          report={flat('见 [坏链接](perga://source/src_dead#q0)。')}
          empty={EMPTY}
          onOpenSourceLink={onOpenSourceLink}
        />,
      );
      screen.getByRole('button', { name: '坏链接' }).click();
      expect(onOpenSourceLink).toHaveBeenCalledWith({
        destination: 'perga://source/src_dead#q0', sourceId: null, quoteId: null,
      });
    });

    it('does not hand a source citation to the track or file callbacks', () => {
      const onOpenLink = vi.fn();
      const onOpenFileLink = vi.fn();
      const onOpenSourceLink = vi.fn();
      render(
        <ReportDocument
          report={flat('[x](perga://source/src_2c9e0a1b#q1)')}
          empty={EMPTY}
          onOpenLink={onOpenLink}
          onOpenFileLink={onOpenFileLink}
          onOpenSourceLink={onOpenSourceLink}
          fileRoot="/repo"
        />,
      );
      screen.getByRole('button', { name: 'x' }).click();
      expect(onOpenSourceLink).toHaveBeenCalledTimes(1);
      expect(onOpenLink).not.toHaveBeenCalled();
      expect(onOpenFileLink).not.toHaveBeenCalled();
    });

    it('renders a source citation as a badge plus label, not a control, when no handler is injected', () => {
      const { container } = render(
        <ReportDocument report={flat('据 [Mikko 日志](perga://source/src_2c9e0a1b#q1)。')} empty={EMPTY} />,
      );
      expect(container.querySelectorAll('button, a').length).toBe(0);
      const citation = container.querySelector('[data-nc-report-source-citation]');
      expect(citation).not.toBeNull();
      expect(citation?.textContent).toBe(`${SOURCE_PANEL_COPY.citationBadge}Mikko 日志`);
      expect(container.innerHTML).not.toContain('perga://source');
    });

    it('hands a table cell citation the same source handler as the prose', () => {
      const onOpenSourceLink = vi.fn<(target: ReportSourceLinkTarget) => void>();
      const { container } = render(
        <ReportDocument
          report={blocked(
            prose('b-1', '据 [Mikko 日志](perga://source/src_2c9e0a1b#q1)。'),
            prose('b-2', '| 指标 | 来源 |\n| --- | --- |\n| 布伦特收盘 | [AP](perga://source/src_ddef99cc#q1) |'),
          )}
          empty={EMPTY}
          onOpenSourceLink={onOpenSourceLink}
        />,
      );
      expect(container.querySelectorAll('a').length).toBe(0);
      screen.getByRole('button', { name: 'AP' }).click();
      expect(onOpenSourceLink).toHaveBeenCalledWith({
        destination: 'perga://source/src_ddef99cc#q1', sourceId: 'src_ddef99cc', quoteId: 'q1',
      });
      expect(container.querySelectorAll('td [data-nc-report-source-link]').length).toBe(1);
    });

    it('renders a citation as plain text when no handler is injected', () => {
      const { container } = render(
        <ReportDocument report={flat('See [the model](perga://track/w-2#b-3).')} empty={EMPTY} />,
      );
      expect(container.querySelectorAll('button').length).toBe(0);
      expect(container.textContent).toContain('the model');
    });
  });

  it('drops raw HTML rather than rendering it', () => {
    const { container } = render(
      <ReportDocument report={flat('<script>alert(1)</script>\n\nAfter.')} empty={EMPTY} />,
    );
    expect(container.querySelectorAll('script').length).toBe(0);
    expect(container.innerHTML).not.toContain('alert(1)');
    expect(container.textContent).toContain('After.');
  });

  it('falls back to the source when the markdown will not parse', () => {
    const body = `${'> '.repeat(80)}too deep`;
    const { container } = render(<ReportDocument report={flat(body)} empty={EMPTY} />);
    expect(container.querySelector('pre')?.textContent).toContain('too deep');
  });

  describe('typed blocks', () => {
    it('degrades a stored block of the retired view overlay kind to one line and keeps the report', () => {
      const retired = 'view.live';
      const report = readTrackReportPayload({ body: '', blocks: [
          { id: 'b-old', kind: retired, rev: 1, payload: { source: 'perga://plugin/operations/capacity', version: 1 } },
          { id: 'b-2', kind: 'prose', rev: 1, payload: { markdown: 'Still readable.' } },
        ] });
      const { container } = render(<ReportDocument report={report} empty={EMPTY} />);
      expect(container.querySelector('#b-old')?.textContent).toBe(`unsupported block kind ${retired}`);
      expect(screen.getByText('Still readable.')).toBeTruthy();
    });

    it('gives each block its id, so a citation has something to land on', () => {
      const { container } = render(<ReportDocument report={blocked(
        prose('b-1', '# One'),
        { id: 'b-2', kind: 'widget', payload: { use: 'builtin:list', from: 'val:log' } },
      )} empty={EMPTY} templateViews={{
        templateId: 'test', dataRev: 0, computeRev: 0, flowRev: 0, widgets: {}, diagnostics: [],
        computed: { log: { items: [{
          id: 'check', title: 'Release review', note: 'See [review notes](./review.md).',
          table: { columns: [{ key: 'result', label: 'Result' }], rows: [{ result: { text: '**Passed**', markdown: true } }] },
        }] } },
      }} />);
      expect(container.querySelector('#b-1')).toBeTruthy();
      const widget = container.querySelector('#b-2');
      expect(widget?.querySelector('table strong')?.textContent).toBe('Passed');
      expect(widget?.textContent).toContain('review notes');
    });

    it('anchors headings on ids the outline can address', () => {
      const { container } = render(
        <ReportDocument report={blocked(prose('b-1', '# One\n\n## Two'))} empty={EMPTY} />,
      );
      expect(container.querySelector('#b-1-h1')?.textContent).toBe('One');
      expect(container.querySelector('#b-1-h2')?.textContent).toBe('Two');
    });

    it('renders sectionH1 chapter headings with stable anchors without repeating across same-section blocks', () => {
      const report = readTrackReportPayload({
        pergaSnapshot: true,
        blocks: [
          { id: 'b_1', kind: 'prose', rev: 1, sectionH1: '子文档', markdown: '### SOP\n\n- item' },
          { id: 'b_2', kind: 'prose', rev: 1, sectionH1: '子文档', markdown: 'Continuation.' },
          { id: 'b_3', kind: 'widget', rev: 1, sectionH1: '指标', payload: { use: 'builtin:metrics', data: { items: [{ label: 'Count', value: '3' }] } } },
        ],
      });
      const { container } = render(<ReportDocument report={report} empty={EMPTY} />);
      expect(container.querySelector('#b_1-h0')?.textContent).toBe('子文档');
      expect(container.querySelector('#b_2-h0')).toBeNull();
      expect(container.querySelector('#b_3-h0')?.textContent).toBe('指标');
      expect(container.querySelectorAll('h2')).toHaveLength(2);
    });

    it('suppresses DOM heading ids in inert prepared previews so live report anchors stay unique', () => {
      const report = readTrackReportPayload({
        pergaSnapshot: true,
        blocks: [
          { id: 'b_1', kind: 'prose', rev: 1, sectionH1: 'Overview', markdown: '## Details\n\nBody.' },
        ],
      });
      const prepared = prepareReportDocument(report);
      expect(prepared.kind).toBe('blocks');
      if (prepared.kind !== 'blocks') return;
      const slot = prepared.blocks[0];
      expect(slot).toBeDefined();
      if (slot === undefined) return;
      const { container } = render(
        <>
          <ReportDocument report={report} preparation={prepared} empty={EMPTY} />
          <aside data-testid="inert-preview">
            {slot.sectionHeading !== null
              ? <PreparedProseBlock prepared={slot.sectionHeading.prose} density="compact" destinationMode="inert" />
              : null}
            {slot.prose !== null
              ? <PreparedProseBlock prepared={slot.prose} density="compact" destinationMode="inert" />
              : null}
          </aside>
        </>,
      );
      expect(container.querySelectorAll('[id="b_1-h0"]')).toHaveLength(1);
      expect(container.querySelectorAll('[id="b_1-h1"]')).toHaveLength(1);
      expect(screen.getByTestId('inert-preview').querySelectorAll('[id]')).toHaveLength(0);
    });

    it('renders inline links in sectionH1 headings, routes chapter vs widget citations distinctly, and preserves BOM-leading headings and indented U+FEFF code', () => {
      const openFile = vi.fn();
      const openSource = vi.fn();
      const report = readTrackReportPayload({
        pergaSnapshot: true,
        blocks: [
          { id: 'chapter', kind: 'prose', rev: 1, sectionH1: '[Docs](./manual.md)', markdown: 'Body paragraph.' },
          { id: 'chapter-h0', kind: 'prose', rev: 1, sectionH1: '[Docs](./manual.md)', markdown: 'Continuation body.' },
          { id: 'b_img', kind: 'prose', rev: 1, sectionH1: '![](./logo.png)', markdown: '## Details\n\nBody.' },
          { id: 'b_bom', kind: 'prose', rev: 1, sectionH1: '[BOM Link](https://github.com/acme/manual/issues/1)', markdown: '\uFEFF## Read me\n\nSee issue #5.' },
          { id: 'b_code', kind: 'prose', rev: 1, sectionH1: 'Indented BOM Code', markdown: '    \uFEFF' },
          {
            id: 'b_widget',
            kind: 'widget',
            rev: 1,
            sectionH1: 'Metrics [S1](perga://source/heading)',
            payload: {
              use: 'builtin:metrics',
              data: {
                summary: 'Summary [S2](perga://source/widget)',
                items: [{ label: 'Total', value: '5' }],
              },
            },
          },
        ],
      });
      const baseProps = {
        report,
        empty: EMPTY,
        fileRoot: '/workspace',
        onOpenFileLink: openFile,
        onOpenSourceLink: openSource,
      };
      const { container, rerender } = render(<ReportDocument {...baseProps} />);
      const heading = container.querySelector<HTMLElement>('#chapter-s1');
      expect(heading?.tagName).toBe('H2');
      expect(heading?.getAttribute('data-nc-report-section-heading')).toBe('');
      expect(heading?.getAttribute('data-nc-report-markdown-block')).toBe('0');
      expect(container.querySelectorAll('[id="chapter-h0"]')).toHaveLength(1);
      expect(container.querySelector('#chapter-h0')?.tagName).toBe('DIV');
      expect(container.querySelector('#b_img-h1')?.textContent).toBe('Details');
      expect(container.querySelector('#b_img-h0')).toBeNull();
      expect(container.querySelector('#b_bom-h0')?.textContent).toBe('BOM Link');
      expect(container.querySelector('#b_bom-h0 button[data-nc-ref-kind="web"]')?.textContent).toBe('BOM Link');
      expect(container.querySelector('#b_bom p button[data-nc-ref-kind="web"]')?.textContent).toBe('issue #5');
      expect(container.querySelector('#b_bom-h1')?.textContent).toBe('Read me');
      expect(container.querySelector('#b_code pre code')?.textContent).toBe('\uFEFF');
      const chapterBodyParagraph = container.querySelector<HTMLElement>('#chapter p[data-nc-report-markdown-block="0"]');
      expect(chapterBodyParagraph?.textContent).toBe('Body paragraph.');
      expect(reportSourcePosition(heading)).toEqual({ blockId: 'chapter', markdownBlock: 0, sectionHeading: true });
      expect(reportSourcePosition(chapterBodyParagraph)).toEqual({ blockId: 'chapter', markdownBlock: 0 });
      screen.getByRole('button', { name: 'Docs' }).click();
      expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: 'manual.md' });

      const headingCite = screen.getByRole('button', { name: /S1/ });
      const widgetCite = screen.getByRole('button', { name: /S2/ });
      const headingPosition = reportSourcePosition(headingCite);
      const widgetPosition = reportSourcePosition(widgetCite);
      expect(headingPosition).toEqual({ blockId: 'b_widget', markdownBlock: 0, sectionHeading: true });
      expect(widgetPosition).toEqual({ blockId: 'b_widget', markdownBlock: 0 });

      // Widget summary citation (markdownBlock: 0, no sectionHeading flag) stays after the widget.
      rerender(
        <ReportDocument {...baseProps}
          sourceInsertion={{
            position: widgetPosition,
            content: <div data-testid="widget-source">Widget evidence</div>,
          }} />,
      );
      const widgetBlock = container.querySelector('#b_widget')!;
      const widgetHeading = widgetBlock.querySelector('#b_widget-h0')!;
      const widgetSource = screen.getByTestId('widget-source');
      expect(widgetBlock.lastElementChild).toBe(widgetSource);
      expect(widgetHeading.nextElementSibling).not.toBe(widgetSource);

      // Chapter heading citation (sectionHeading: true) inserts right after the chapter heading.
      rerender(
        <ReportDocument {...baseProps}
          sourceInsertion={{
            position: headingPosition,
            content: <div data-testid="heading-source">Heading evidence</div>,
          }} />,
      );
      expect(widgetHeading.nextElementSibling).toBe(screen.getByTestId('heading-source'));
    });

    it('degrades one unreadable block and keeps the rest of the document', () => {
      const { container } = render(<ReportDocument report={blocked(
        { id: 'b-1', kind: 'unsupported', declaredKind: 'chart.sankey' },
        prose('b-2', 'Still readable.'),
      )} empty={EMPTY} />);
      expect(container.textContent).toContain('unsupported block kind chart.sankey');
      expect(container.textContent).toContain('Still readable.');
    });

    it('marks a cited block in the sidenote, and only a cited one', () => {
      const { container } = render(<ReportDocument
        report={blocked(prose('b-1', 'Cited.'), prose('b-2', 'Not cited.'))}
        backlinkCounts={new Map([['b-1', 3]])}
        empty={EMPTY}
      />);
      expect(container.textContent).toContain('◂ 3');
      expect(container.textContent?.match(/◂/g)?.length).toBe(1);
    });
  });
});

it('shares destination admission through the public link capability and preserves inert labels', () => {
  const open = vi.fn();
  const { rerender } = render(<ReportTextLink href="./notes.md" label="Notes" referenceRepository={null}
    fileRoot="/workspace" onOpenFileLink={open}><strong>Notes</strong></ReportTextLink>);
  screen.getByRole('button', { name: 'Notes' }).click();
  expect(open).toHaveBeenCalledExactlyOnceWith({ path: 'notes.md' });
  rerender(<ReportTextLink href="javascript:alert(1)" label="Notes" referenceRepository={null}
    fileRoot="/workspace" onOpenFileLink={open}><strong>Notes</strong></ReportTextLink>);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  rerender(<ReportTextLink href="./notes.md" label="Notes" referenceRepository={null}
    destinationMode="inert" fileRoot="/workspace" onOpenFileLink={open}><strong>Notes</strong></ReportTextLink>);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Notes').tagName).toBe('STRONG');
  expect(open).toHaveBeenCalledTimes(1);
});

it('renders inline and display formulas in report prose while keeping code literal', () => {
  const { container } = render(<ReportDocument report={flat('Inline $x^2$.\n\n$$\n\\frac{1}{2}\n$$\n\n`$x$`')} empty={EMPTY} />);
  expect(container.querySelectorAll('math')).toHaveLength(2);
  expect(container.querySelector('code')?.textContent).toBe('$x$');
});

it('renders prose blocks strictly read-only without any Edit button', () => {
  render(<ReportDocument report={{ ...blocked(prose('readonly', 'Read-only publication prose')), docRev: 1 }} empty={EMPTY} />);
  expect(screen.getByText('Read-only publication prose')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Edit/i })).toBeNull();
});

it('resolves perga://report shorthands via explicit trackId without linkPreview and tags source citations with data-nc-ref-kind', () => {
  const openLink = vi.fn();
  const openSource = vi.fn();
  const { container } = render(
    <>
      <ReportTextLink href="perga://report/b_thesis" label="Thesis" trackId="trk_42" referenceRepository={null} onOpenLink={openLink}>
        Thesis
      </ReportTextLink>
      <ReportTextLink href="perga://source/src_1234abcd" label="10-K" referenceRepository={null} onOpenSourceLink={openSource}>
        10-K
      </ReportTextLink>
      <ReportTextLink href="perga://source/src_5678ef01" label="Filing" referenceRepository={null}>
        Filing
      </ReportTextLink>
    </>,
  );
  const reportBtn = screen.getByRole('button', { name: 'Thesis' });
  expect(reportBtn.getAttribute('data-nc-ref-kind')).toBe('report');
  reportBtn.click();
  expect(openLink).toHaveBeenCalledExactlyOnceWith({ trackId: 'trk_42', blockId: 'b_thesis' });

  const sourceBtn = screen.getByRole('button', { name: '10-K' });
  expect(sourceBtn.getAttribute('data-nc-ref-kind')).toBe('source');
  sourceBtn.click();
  expect(openSource).toHaveBeenCalledExactlyOnceWith({ destination: 'perga://source/src_1234abcd', sourceId: 'src_1234abcd', quoteId: null });

  expect(container.querySelector('[data-nc-report-source-citation][data-nc-ref-kind="source"]')?.textContent).toContain('Filing');
});
