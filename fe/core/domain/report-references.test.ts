import { expect, it } from 'vitest';
import { barePergaIdReferences, reportReferenceRepository, reportTextReferences, qualifiedReportFileReference, qualifiedReportInlineReference } from './report-references.js';
import { parseReportFileLink, reportFileNavigationPath } from './report-file.js';

it('derives one repository only from explicit visible Markdown links', () => {
  expect(reportReferenceRepository(['[issue](https://github.com/example/project/issues/1)', '[PR](https://github.com/example/project/pull/2)']))
    .toEqual({ owner: 'example', name: 'project' });
  expect(reportReferenceRepository(['<!-- [x](https://github.com/hidden/project/issues/1) -->', '```md\n[x](https://github.com/code/project/issues/1)\n```', '`https://github.com/code/project/issues/1`'])).toBeNull();
  expect(reportReferenceRepository(['[a](https://github.com/one/project/issues/1)', '[b](https://github.com/two/project/issues/2)'])).toBeNull();
  expect(reportReferenceRepository(['issue #2420'])).toBeNull();
});

it('resolves issue and PR shorthands without changing their spelling', () => {
  const text = '调查 issue #2420；PR #2484 与 Pull request #9。';
  const parts = reportTextReferences(text, { owner: 'example', name: 'project' });
  expect(parts.map(part => part.text).join('')).toBe(text);
  expect(parts.filter(part => part.destination !== null).map(part => part.destination)).toEqual([
    'https://github.com/example/project/issues/2420', 'https://github.com/example/project/pull/2484', 'https://github.com/example/project/pull/9',
  ]);
});

it('does not guess repositories or accept invalid issue numbers/context', () => {
  for (const repository of [null, { owner: 'evil/other', name: 'project' }]) {
    expect(reportTextReferences('issue #2420', repository)).toEqual([{ text: 'issue #2420', destination: null }]);
  }
  for (const text of ['issue #0', 'PR #01', 'issue #9007199254740992']) {
    expect(reportTextReferences(text, { owner: 'example', name: 'project' })).toEqual([{ text, destination: null }]);
  }
});

it.each(['fe/core/track.ts:12-20', './docs/report.md', '~/docs/report.md#L4-L8', '../docs/report.md', '/repo/fe/track.ts:12,20-30'])('recognizes qualified source %s with its suffix', value => {
  expect(qualifiedReportFileReference(value)).toBe(true);
  const parts = reportTextReferences('查看 ' + value + '。', null);
  expect(parts.map(part => part.text).join('')).toBe('查看 ' + value + '。');
  expect(parts.find(part => part.destination)?.destination).toBe(value);
});

it('normalizes source line/range suffixes through the file owner', () => {
  expect(parseReportFileLink('fe/core/track.ts:12-20,25:3')).toEqual({ path: 'fe/core/track.ts' });
  const target = parseReportFileLink('../../outside.ts:1-2');
  expect(target).not.toBeNull();
  expect(target).toEqual({ path: '../../outside.ts', line: 1, endLine: 2 });
  expect(target !== null && reportFileNavigationPath('/repo', target.path)).toBe('../../outside.ts');
});

it.each(['_local/2026-11-17/交付-productlist-pl_tianji1116.md', '交付/报告.md', './docs/cafe\u0301.md:12-20'])('recognizes the complete Unicode inline-code file path %s', value => {
  expect(qualifiedReportFileReference(value)).toBe(true);
});

it.each(['tasks/green_shared/deliverables/productlist_pl_tianji1116/', '交付/报告/', '交付/报告', '报告.md', 'cat 交付/报告.md', 'https://example.com/交付/报告.md'])('keeps non-file expressions out of inline-code navigation: %s', value => {
  expect(qualifiedReportFileReference(value)).toBe(false);
});

it.each(['foo.bar', 'api_suite', '/api/tracks', 'cargo fmt --check', 'https://evil.invalid/a/code.ts', 'javascript:bad/code.ts', 'user@folder/code.ts'])('does not turn unrelated expression %s into a file destination', text => {
  expect(reportTextReferences(text, null)).toEqual([{ text, destination: null }]);
});

it('links complete minted IDs in text and inline code', () => {
  const track = `trk_${'a'.repeat(32)}`;
  const session = `ses_${'0'.repeat(32)}`;
  expect(reportTextReferences(`See (${track}) and ${session}.`, null)).toEqual([
    { text: 'See (', destination: null },
    { text: track, destination: `perga://track/${track}` },
    { text: ') and ', destination: null },
    { text: session, destination: `perga://session/${session}` },
    { text: '.', destination: null },
  ]);
  expect(qualifiedReportInlineReference(track)).toBe(`perga://track/${track}`);
  expect(qualifiedReportInlineReference(session)).toBe(`perga://session/${session}`);
  expect(qualifiedReportInlineReference('src/main.ts')).toBe('src/main.ts');
});

it('leaves partial and embedded IDs alone', () => {
  const id = `ses_${'a'.repeat(32)}`;
  for (const text of [`session_${id}`, `other-${id}`, `${id}-backup`, `https://host/${id}`, `src/${id}`,
    `https://host/?session=${id}`, `https://host/#${id}`, `src\\${id}`, `${id}/archive`, `${id}.md`, `${id}2`, id.slice(0, -1), id.toUpperCase()]) {
    expect(reportTextReferences(text, null)).toEqual([{ text, destination: null }]);
    expect(barePergaIdReferences(text)).toEqual([{ text, destination: null }]);
    expect(qualifiedReportInlineReference(text)).toBeNull();
  }
});

it('recognizes only bare Perga IDs in barePergaIdReferences while leaving file paths and PR shorthands literal', () => {
  const session = `ses_${'1'.repeat(32)}`;
  expect(barePergaIdReferences(`See src/main.ts, PR #12, and ${session}.`)).toEqual([
    { text: 'See src/main.ts, PR #12, and ', destination: null },
    { text: session, destination: `perga://session/${session}` },
    { text: '.', destination: null },
  ]);
  expect(barePergaIdReferences('Plain src/main.ts text')).toEqual([
    { text: 'Plain src/main.ts text', destination: null },
  ]);
});
