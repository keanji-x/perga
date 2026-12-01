import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { expect, it } from 'vitest';

function css(file: string) {
  return postcss.parse(readFileSync(resolve(import.meta.dirname, '../../web/src/styles', file), 'utf8'));
}

it('imports the vendor aggregate without an outer layer and puts its libraries in the vendor layer', () => {
  const aggregateImports: string[] = [];
  css('entry.css').walkAtRules('import', rule => {
    if (rule.params.startsWith('"./vendor.css"')) aggregateImports.push(rule.params);
  });
  expect(aggregateImports).toEqual(['"./vendor.css"']);

  const imports: string[] = [];
  css('vendor.css').walkAtRules('import', rule => { imports.push(rule.params); });
  expect(imports).toEqual([
    '"@xterm/xterm/css/xterm.css" layer(vendor)',
    '"katex/dist/katex.min.css" layer(vendor)',
  ]);
});
