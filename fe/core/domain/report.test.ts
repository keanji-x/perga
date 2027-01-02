import { describe,expect,it } from 'vitest';

import { deriveMarkdownOutline, deriveReportOutline, parseReportLink, parseSessionLink, readTrackReportPayload, reportSectionHeadingId, resolveReportSectionPlan, sessionLinkUrl, trackReportLinkUrl } from './report.js';
import { reportDocumentReferenceRepository } from './report-references.js';
function prose(id: string, markdown: string, sectionH1?: string | null) {
  return { id, kind: 'prose', rev: 1, ...(sectionH1 !== undefined ? { sectionH1 } : {}), payload: { markdown } };
}

describe('readTrackReport', () => {
  it('keeps pinned context on an otherwise empty report and out of its outline', () => {
    const pin = { pinnedMarkdown: '# Instructions', pinnedRev: 3 };
    const report = readTrackReportPayload({ ...pin, pergaSnapshot: true, blocks: [prose('seed', '')] });
    expect(report).toMatchObject(pin);
    expect(deriveReportOutline(report?.blocks ?? null)).toEqual([]);
    expect(readTrackReportPayload({ ...pin, pinnedMarkdown: '' })).toBeNull();
  });

  it('reads the summary and body from the report payload', () => {
    expect(readTrackReportPayload({ summary: 'One line', body: '# Goal\n\nDo the thing.' }))
      .toEqual({ pinnedMarkdown: '', pinnedRev: 0, summary: 'One line', body: '# Goal\n\nDo the thing.', blocks: null });
  });

  it('keeps a report with a summary and a blank body', () => {
    expect(readTrackReportPayload({ summary: 'Agent finished the migration.', body: '  ' }))
      .toEqual({ pinnedMarkdown: '', pinnedRev: 0, summary: 'Agent finished the migration.', body: '', blocks: null });
  });

  it('ignores unknown payload fields', () => {
    expect(readTrackReportPayload({ summary: 's', body: 'b', future: {} })?.body).toBe('b');
  });

  it.each([undefined, 'nope', {}, { body: '   \n  ' }, { body: '', blocks: [] }, 42])('reads null for %j', payload => {
    expect(readTrackReportPayload(payload)).toBeNull();
  });

  it('reads the typed blocks, which are what carries each block id', () => {
    const report = readTrackReportPayload({
        body: '# Goal',
        blocks: [
          prose('b-1', '# Goal'),
          { id: 'b-2', kind: 'widget', rev: 3, payload: { use: 'builtin:flow' } },
        ],
    });
    expect(report?.blocks?.map((block) => [block.id, block.kind]))
      .toEqual([['b-1', 'prose'], ['b-2', 'widget']]);
  });

  it('drops one wire-invalid block while keeping the other blocks', () => {
    const report = readTrackReportPayload({
        body: '# Goal',
        blocks: [prose('b-1', '# Goal'), { id: '', kind: 'prose', payload: {} }, prose('b-2', 'Still here.')],
    });
    expect(report?.blocks?.map((block) => block.id)).toEqual(['b-1', 'b-2']);
  });

  it('falls back to body when blocks is not an array', () => {
    expect(readTrackReportPayload({ body: '# Goal', blocks: 'nope' }))
      .toEqual({ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '# Goal', blocks: null });
  });

  it.each(['checkpoints', 'chart.candles', 'chart.series', 'view', 'app', 'preview', 'objective', 'table', 'html', 'task'])(
    'preserves the anchor of a historical %s block',
    kind => {
      const report = readTrackReportPayload({ blocks: [
        { id: 'old', kind, rev: 3, payload: { title: 'Old block' } },
        prose('current', '# Current'),
      ] });
      expect(report?.blocks).toEqual([
        { id: 'old', kind: 'unsupported', declaredKind: kind },
        { id: 'current', kind: 'prose', payload: { markdown: '# Current' } },
      ]);
    },
  );

  it('decodes the documented builtin:flow example from the Host markdown field', () => {
    const payload = { use: 'builtin:flow' };
    const report = readTrackReportPayload({ blocks: [{ id: 'flow', kind: 'widget', markdown: JSON.stringify(payload) }] });
    expect(report?.blocks).toEqual([{ id: 'flow', kind: 'widget', payload }]);
  });

  it('marks a legacy builtin:flow payload with view as unsupported', () => {
    const report = readTrackReportPayload({ blocks: [
      { id: 'flow', kind: 'widget', payload: { use: 'builtin:flow', view: 'flow' } },
    ] });
    expect(report?.blocks).toEqual([{ id: 'flow', kind: 'unsupported', declaredKind: 'widget' }]);
  });
});

describe('deriveReportOutline', () => {
  it('previews section prose without markdown syntax or content from the next section', () => {
    const blocks = readTrackReportPayload({ body: 'x', blocks: [
      prose('b-1', '# One\n\nThe **first** [answer](https://example.com).\n\n# Two\n\nSecond answer.'),
    ] })?.blocks ?? null;
    expect(deriveReportOutline(blocks).map(item => item.excerpt)).toEqual([
      'The first answer.', 'Second answer.',
    ]);
  });

  it('assembles a section across continuation blocks and stops before the next heading', () => {
    const blocks = readTrackReportPayload({ body: 'x', blocks: [
      prose('b-1', '# Findings'),
      prose('b-2', 'The actual findings live in this continuation block.'),
      prose('b-3', 'More **evidence** before the next section.\n\n# Next section\n\nUnrelated details.'),
    ] })?.blocks ?? null;
    expect(deriveReportOutline(blocks).map(item => item.excerpt)).toEqual([
      'The actual findings live in this continuation block. More evidence before the next section.',
      'Unrelated details.',
    ]);
  });

  it('leaves an empty section empty instead of borrowing the next section', () => {
    const blocks = readTrackReportPayload({ body: 'x', blocks: [
      prose('b-1', '# Empty\n\n# Filled\n\nIts own answer.'),
    ] })?.blocks ?? null;
    expect(deriveReportOutline(blocks).map(item => item.excerpt)).toEqual(['', 'Its own answer.']);
  });

  it('keeps H1 sections at the top level and hangs H2 headings beneath them', () => {
    const outline = deriveReportOutline(readTrackReportPayload({
        body: 'x',
        blocks: [prose('b-1', '# One\n\ntext\n\n## Two\n'), prose('b-2', '# Three\n')],
    })?.blocks ?? null);
    expect(outline.map((item) => [item.number, item.label, item.blockId])).toEqual([
      [1, 'One', 'b-1-h1'],
      [2, 'Three', 'b-2-h1'],
    ]);
    expect(outline[0]?.children).toEqual([{ blockId: 'b-1-h2', label: 'Two' }]);
  });

  it('hangs a non-prose block under the section above it, as evidence rather than a section', () => {
    const outline = deriveReportOutline(readTrackReportPayload({
        body: 'x',
        blocks: [
          prose('b-1', '# Valuation\n'),
          { id: 'b-2', kind: 'widget', rev: 1, payload: { use: 'builtin:list', from: 'val:prices', title: '600519' } },
        ],
    })?.blocks ?? null);
    expect(outline).toHaveLength(1);
    expect(outline[0]?.children).toEqual([{ blockId: 'b-2', label: '600519' }]);
  });

  it('promotes a leading non-prose block to an unnumbered top-level item', () => {
    const outline = deriveReportOutline(readTrackReportPayload({
        body: 'x',
        blocks: [
          { id: 'b-1', kind: 'widget', rev: 1, payload: { use: 'builtin:table', from: 'val:comparables', title: 'Comparables' } },
          prose('b-2', '# After\n'),
        ],
    })?.blocks ?? null);
    expect(outline.map((item) => [item.number, item.label])).toEqual([
      [null, 'Comparables'],
      [1, 'After'],
    ]);
  });

  it('keeps H2 headings navigable when the report has no preceding H1 and ignores H3', () => {
    const outline = deriveReportOutline(readTrackReportPayload({ body: 'x', blocks: [prose('b-1', '## One\n\n### Deep\n\n## Two\n')] })?.blocks ?? null);
    expect(outline.map((item) => item.label)).toEqual(['One', 'Two']);
  });

  it('is empty for a v1 report, which has no block ids to anchor to', () => {
    expect(deriveReportOutline(null)).toEqual([]);
  });

  it('derives top-level chapters from Perga sectionH1 blocks even when body markdown has no H1/H2', () => {
    const blocks = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [
        prose('b_08f7', '### SOP 与采集入口\n- [keylog SOP](doc/sop.md)', '子文档'),
        prose('b_3324', '| 日期 | 版本 |\n|---|---|\n| 2026-12-10 | 3.13.301 |', '历史报文'),
        prose('b_748f', '**结论：离线静态分析。**\n\n- 明细一', 'Keeta TEE 签名行为核验'),
      ],
    })?.blocks ?? null;

    expect(deriveReportOutline(blocks)).toEqual([
      {
        blockId: reportSectionHeadingId('b_08f7'),
        label: '子文档',
        excerpt: 'keylog SOP',
        number: 1,
        children: [],
      },
      {
        blockId: reportSectionHeadingId('b_3324'),
        label: '历史报文',
        excerpt: '日期 版本 2026-12-10 3.13.301',
        number: 2,
        children: [],
      },
      {
        blockId: reportSectionHeadingId('b_748f'),
        label: 'Keeta TEE 签名行为核验',
        excerpt: '结论：离线静态分析。 明细一',
        number: 3,
        children: [],
      },
    ]);
  });

  it('emits sectionH1 once across consecutive blocks and attaches H2/widgets as children', () => {
    const blocks = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [
        prose('b_1', 'Intro body.\n\n## Sub A\n\nDetails.', 'Analysis'),
        { id: 'b_2', kind: 'widget', rev: 1, sectionH1: 'Analysis', payload: { use: 'builtin:metrics', from: 'val:kpis', title: 'Summary KPIs' } },
        prose('b_3', 'Continuation note.', 'Analysis'),
        { id: 'b_4', kind: 'widget', rev: 1, sectionH1: 'Metrics Only', payload: { use: 'builtin:table', from: 'val:breakdown', title: 'Breakdown' } },
      ],
    })?.blocks ?? null;

    const outline = deriveReportOutline(blocks);
    expect(outline.map(item => [item.number, item.blockId, item.label])).toEqual([
      [1, 'b_1-h0', 'Analysis'],
      [2, 'b_4-h0', 'Metrics Only'],
    ]);
    expect(outline[0]?.excerpt).toBe('Intro body. Details. Continuation note.');
    expect(outline[0]?.children).toEqual([
      { blockId: 'b_1-h1', label: 'Sub A' },
      { blockId: 'b_2', label: 'Summary KPIs' },
    ]);
    expect(outline[1]?.children).toEqual([{ blockId: 'b_4', label: 'Breakdown' }]);
  });

  it('avoids shadowing block IDs, binds empty-label synthetic headings without hijacking H2 anchors, resolves heading links, and preserves indentation', () => {
    const blocks = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [
        prose('chapter', 'Intro.', '[Docs](./manual.md)'),
        prose('chapter-h0', 'More details.', '[Docs](./manual.md)'),
        prose('b_img', '## Detail\n\nBody.', '![](./logo.png)'),
        prose('b_indented', '    # Indented code block'),
      ],
    })?.blocks ?? null;
    expect(blocks).not.toBeNull();

    const plan = resolveReportSectionPlan(blocks!);
    expect(plan[0]?.sectionHeadingId).toBe('chapter-s1');
    expect(plan[0]?.sectionHeadingId).not.toBe('chapter-h0');
    expect(plan[1]?.sectionHeadingId).toBeNull();
    expect(plan[3]?.sectionHeadingId).toBeNull();

    const outline = deriveReportOutline(blocks);
    expect(outline).toEqual([
      {
        blockId: 'chapter-s1',
        label: 'Docs',
        excerpt: 'Intro. More details. Body. # Indented code block',
        number: 1,
        children: [{ blockId: 'b_img-h1', label: 'Detail' }],
      },
    ]);

    const repoReport = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [
        prose('b_1', 'See issue #2.', '[Repo A](https://github.com/org-a/repo-a/issues/1)'),
        prose('b_2', '[Repo B](https://github.com/org-b/repo-b/issues/3)', 'Other'),
      ],
    });
    expect(reportDocumentReferenceRepository(repoReport)).toBeNull();
    const singleRepo = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [prose('b_1', 'See issue #2.', '[Repo A](https://github.com/org-a/repo-a/issues/1)')],
    });
    expect(reportDocumentReferenceRepository(singleRepo)).toEqual({ owner: 'org-a', name: 'repo-a' });
  });

  it('compares raw sectionH1 values ordinally (preserving U+FEFF), preserves BOM-leading/near-limit bodies, and preserves indented U+FEFF code', () => {
    const bomReport = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [
        prose('b_a', 'First body.', 'Chapter'),
        prose('b_b', 'Second body.', '\uFEFFChapter'),
        prose('b_bom', '\uFEFF## Read me\n\nSee issue #5.', '[Docs](https://github.com/acme/manual/issues/1)'),
        prose('b_code', '    \uFEFF', 'Code Chapter'),
      ],
    });
    const blocks = bomReport?.blocks ?? null;
    expect(blocks).not.toBeNull();
    expect(blocks![1]?.sectionH1).toBe('\uFEFFChapter');

    const plan = resolveReportSectionPlan(blocks!);
    expect(plan.map(entry => entry.sectionHeadingId)).toEqual(['b_a-h0', 'b_b-h0', 'b_bom-h0', 'b_code-h0']);

    const outline = deriveReportOutline(blocks);
    expect(outline.map(item => [item.number, item.blockId, item.label, item.children])).toEqual([
      [1, 'b_a-h0', 'Chapter', []],
      [2, 'b_b-h0', 'Chapter', []],
      [3, 'b_bom-h0', 'Docs', [{ blockId: 'b_bom-h1', label: 'Read me' }]],
      [4, 'b_code-h0', 'Code Chapter', []],
    ]);
    expect(outline[2]?.excerpt).toBe('See issue #5.');
    expect(reportDocumentReferenceRepository(bomReport)).toEqual({ owner: 'acme', name: 'manual' });

    // A body just below the 2,000,000-character parse cap must stay parsed independently of sectionH1.
    const bodyPrefix = '## Tail\n\n';
    const nearLimitBody = `${bodyPrefix}${'a'.repeat(1_999_999 - bodyPrefix.length)}`;
    expect(nearLimitBody.length).toBe(1_999_999);
    const nearLimitReport = readTrackReportPayload({
      pergaSnapshot: true,
      blocks: [prose('b_big', nearLimitBody, '[Big Docs](https://github.com/acme/large/issues/9)')],
    });
    const bigOutline = deriveReportOutline(nearLimitReport?.blocks ?? null);
    expect(bigOutline.map(item => [item.blockId, item.label, item.children])).toEqual([
      ['b_big-h0', 'Big Docs', [{ blockId: 'b_big-h1', label: 'Tail' }]],
    ]);
    expect(reportDocumentReferenceRepository(nearLimitReport)).toEqual({ owner: 'acme', name: 'large' });
  });
});

describe('deriveMarkdownOutline', () => {
  it('keeps multi-H1 files at H1 top level with H2 children using file-viewer heading ids', () => {
    const outline = deriveMarkdownOutline('# Alpha\n\nAlpha body.\n\n## Alpha Sub\n\nSub body.\n\n# Beta\n\nBeta body.');
    expect(outline).toEqual([
      {
        blockId: 'md-h-0',
        label: 'Alpha',
        excerpt: 'Alpha body. Sub body.',
        number: 1,
        children: [{ blockId: 'md-h-1', label: 'Alpha Sub' }],
      },
      {
        blockId: 'md-h-2',
        label: 'Beta',
        excerpt: 'Beta body.',
        number: 2,
        children: [],
      },
    ]);
  });

  it('promotes H2 sections when a Markdown file has a single H1 title so the rail stays navigable', () => {
    const outline = deriveMarkdownOutline('# Guide\n\nIntro.\n\n## Setup\n\nInstall steps.\n\n### Prereqs\n\nNode 24.\n\n## Usage\n\nRun it.');
    expect(outline).toEqual([
      { blockId: 'md-h-0', label: 'Guide', excerpt: 'Intro.', number: 1, children: [] },
      { blockId: 'md-h-1', label: 'Setup', excerpt: 'Install steps. Node 24.', number: 2, children: [{ blockId: 'md-h-2', label: 'Prereqs' }] },
      { blockId: 'md-h-3', label: 'Usage', excerpt: 'Run it.', number: 3, children: [] },
    ]);
  });

  it('falls back to H3 headings when a Markdown file has fewer than two H1/H2 headings and resolves document-wide reference links in excerpts', () => {
    const outline = deriveMarkdownOutline('### First\n\nSee [Guide][ref].\n\n### Second\n\nTwo.\n\n[ref]: https://example.com/guide');
    expect(outline.map(item => [item.blockId, item.label, item.excerpt])).toEqual([
      ['md-h-0', 'First', 'See Guide.'],
      ['md-h-1', 'Second', 'Two.'],
    ]);
  });
});

describe('parseReportLink', () => {
  it('accepts Flow anchors and drops malformed node IDs', () => {
    expect(parseReportLink('perga://track/trk_review#flow:review-2'))
      .toEqual({ trackId: 'trk_review', blockId: 'flow:review-2' });
    expect(parseReportLink('perga://track/trk_1#flow:deploy:check'))
      .toEqual({ trackId: 'trk_1', blockId: 'flow:deploy:check' });
    expect(parseReportLink('perga://track/trk_1#flow:Deploy'))
      .toEqual({ trackId: 'trk_1', blockId: null });
    expect(parseReportLink('perga://track/trk_review#flow:../../etc/passwd'))
      .toEqual({ trackId: 'trk_review', blockId: null });
  });

  it('emits and decodes canonical Track destinations', () => {
    const destination = trackReportLinkUrl('a space');
    expect(destination).toBe('perga://track/a%20space');
    expect(parseReportLink(destination)).toEqual({ trackId: 'a space', blockId: null });
  });
  it('resolves a track link with a block fragment', () => {
    expect(parseReportLink('perga://track/w-2#b-1')).toEqual({ trackId: 'w-2', blockId: 'b-1' });
  });

  it('resolves a track link without a fragment', () => {
    expect(parseReportLink('perga://track/w-2')).toEqual({ trackId: 'w-2', blockId: null });
  });

  it('keeps a malformed percent escape as a usable raw track target', () => {
    expect(() => parseReportLink('perga://track/%E0%A4%A')).not.toThrow();
    expect(parseReportLink('perga://track/%E0%A4%A'))
      .toEqual({ trackId: '%E0%A4%A', blockId: null });
  });

  it('drops a malformed fragment but keeps the track', () => {
    expect(parseReportLink('perga://track/w-2#../../etc/passwd'))
      .toEqual({ trackId: 'w-2', blockId: null });
  });

  it.each([
    ['a plain http url', 'https://example.com'],
    ['the removed wave scheme', 'perga://wave/w-2'],
    ['an Area destination', 'perga://area/c-1'],
    ['a javascript url', 'javascript:alert(1)'],
  ])('reads null for %s, which the renderer then shows as plain text', (_label, url) => {
    expect(parseReportLink(url)).toBeNull();
  });
});

describe('parseSessionLink', () => {
  it('round-trips session destinations and decodes valid escapes', () => {
    expect(sessionLinkUrl('ses_A-1.2')).toBe('perga://session/ses_A-1.2');
    expect(parseSessionLink(sessionLinkUrl('ses_A-1.2'))).toEqual({ sessionId: 'ses_A-1.2' });
    expect(parseSessionLink('perga://session/%73es_A')).toEqual({ sessionId: 'ses_A' });
    expect(parseSessionLink(sessionLinkUrl('a'.repeat(128)))).toEqual({ sessionId: 'a'.repeat(128) });
    expect(parseSessionLink('perga://track/ses_A')).toBeNull();
  });

  it.each(['', ' ', 'ses_a%20', 'ses_a\n', '../etc', 'ses_a/b', 'ses_a%2Fb', 'ses_a%5Cb', '..',
    'ses_a?limit=1', 'ses_a#turn', 'ses_a%3F', 'ses_a%23', '%2573es_a', '%zz', 'a'.repeat(129),
  ])('rejects invalid session IDs %j', id => {
    expect(parseSessionLink(`perga://session/${id}`)).toBeNull();
  });
});
