// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { isHtmlPath, isPdfPath } from './file-kind.ts';

/** The html block's shared kernel fixture: what the block accepts, the viewer frames, and the route serves as a page. */
const fixture = JSON.parse(readFileSync(new URL('../../../../core/domain/fixtures/report-html-path-v1.json', import.meta.url), 'utf8')) as {
  accept: string[];
  refuse: string[];
};

describe('isHtmlPath', () => {
  it('frames every path the html block accepts', () => {
    expect(fixture.accept.filter((path) => !isHtmlPath(path))).toEqual([]);
  });

  // The route trims a path and reads a bare `.html` as a dotfile: neither is served as a page.
  it.each(['.html', 'docs/.html', 'docs/.HTM', ' .html', 'docs/a.html ', '\tdocs/a.html', 'docs/a.txt'])(
    'shows %j as source', (path) => {
      expect(isHtmlPath(path)).toBe(false);
    },
  );
});

describe('isPdfPath', () => {
  it.each(['guide.pdf', 'docs/Guide.PdF', '/tmp/x.PDF'])('recognizes %j', path => {
    expect(isPdfPath(path)).toBe(true);
  });

  it.each(['.pdf', 'docs/.PDF', 'guide.pdf.txt', 'guide.pdf/', 'guide.pdf '])('ignores %j', path => {
    expect(isPdfPath(path)).toBe(false);
  });
});
