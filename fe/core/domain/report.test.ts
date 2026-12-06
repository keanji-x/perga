import { describe,expect,it } from 'vitest';

import { deriveReportOutline, parseReportLink, parseSessionLink, readTrackReportPayload, sessionLinkUrl, trackReportLinkUrl } from './report.js';
function prose(id: string, markdown: string) {
  return { id, kind: 'prose', rev: 1, payload: { markdown } };
}

describe('readTrackReport', () => {
  it('reads the summary and body from the report payload', () => {
    expect(readTrackReportPayload({ summary: 'One line', body: '# Goal\n\nDo the thing.' }))
      .toEqual({ summary: 'One line', body: '# Goal\n\nDo the thing.', blocks: null });
  });

  it('keeps a report with a summary and a blank body', () => {
    expect(readTrackReportPayload({ summary: 'Agent finished the migration.', body: '  ' }))
      .toEqual({ summary: 'Agent finished the migration.', body: '', blocks: null });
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
          { id: 'b-2', kind: 'widget', rev: 3, payload: { use: 'builtin:flow', view: 'flow' } },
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
      .toEqual({ summary: '', body: '# Goal', blocks: null });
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
    const payload = { use: 'builtin:flow', view: 'flow' };
    const report = readTrackReportPayload({ blocks: [{ id: 'flow', kind: 'widget', markdown: JSON.stringify(payload) }] });
    expect(report?.blocks).toEqual([{ id: 'flow', kind: 'widget', payload }]);
  });

  it('marks builtin:flow without the required view field as unsupported', () => {
    const report = readTrackReportPayload({ blocks: [
      { id: 'flow', kind: 'widget', payload: { use: 'builtin:flow' } },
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
          { id: 'b-2', kind: 'widget', rev: 1, payload: { use: 'builtin:list', view: 'prices', title: '600519' } },
        ],
    })?.blocks ?? null);
    expect(outline).toHaveLength(1);
    expect(outline[0]?.children).toEqual([{ blockId: 'b-2', label: '600519' }]);
  });

  it('promotes a leading non-prose block to an unnumbered top-level item', () => {
    const outline = deriveReportOutline(readTrackReportPayload({
        body: 'x',
        blocks: [
          { id: 'b-1', kind: 'widget', rev: 1, payload: { use: 'builtin:table', view: 'comparables', title: 'Comparables' } },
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
