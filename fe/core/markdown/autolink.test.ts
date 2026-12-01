import { expect, it } from 'vitest';
import { parse } from './public.js';

const docs = 'https://docs.example.com/documentation';
const gitlab = 'https://gitlab.com/group/project/-/merge_requests/42';
const pull = 'https://github.com/keanji-x/perga/pull/301';
const www = 'www.example.test/install';
const deliberate = 'https://example.org/wiki/条目（消歧义）';

function blocks(source: string) {
  const result = parse(source);
  if (result.status !== 'ready') throw new Error(result.error.message);
  return result.value.children;
}

function inlines(source: string) {
  const paragraph = blocks(source)[0];
  if (paragraph?.type !== 'paragraph') throw new Error('Expected a parsed paragraph');
  return paragraph.children;
}

it('ends a bare documentation link before Chinese punctuation', () => {
  const url = 'https://docs.example.com/install';
  expect(inlines(`${url}（安装说明）`)).toMatchObject([
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '（安装说明）' },
  ]);
});

it.each([
  [gitlab, '，详情', gitlab],
  ['http://localhost:5173/health', '。状态', 'http://localhost:5173/health'],
  ['https://example.org', '𐩐说明', 'https://example.org'],
  ['www.𠀀.test', '𐩐说明', 'http://www.𠀀.test'],
  [www, '：步骤', `http://${www}`],
  ['www.例子.测试/安装', '：步骤', 'http://www.例子.测试/安装'],
  ['WWW.example.org/path', '；说明', 'http://WWW.example.org/path'],
  ['https://例子.测试/安装指南?版本=中文#步骤', '、参考', 'https://例子.测试/安装指南?版本=中文#步骤'],
  ['https://example.org/wiki/term_(x)?a=1,b=2#part', '！详情', 'https://example.org/wiki/term_(x)?a=1,b=2#part'],
  ['https://example.org/wiki/条目%EF%BC%88v1%EF%BC%89', '？详情', 'https://example.org/wiki/条目%EF%BC%88v1%EF%BC%89'],
  ['https://docs.example.com/icons/😀', '（图标）', 'https://docs.example.com/icons/😀'],
  ['https://docs.example.com/prices/￥10', '（金额）', 'https://docs.example.com/prices/￥10'],
])('uses the bare URL boundary for %s%s', (url, note, destination) => {
  expect(inlines(url + note)).toMatchObject([
    { type: 'link', destination, children: [{ type: 'text', value: url }] },
    { type: 'text', value: note },
  ]);
});

it('preserves markup immediately around a bare link', () => {
  expect(inlines(`PR: ${pull}（分支 \`feat/session-search\`）`)).toMatchObject([
    { type: 'text', value: 'PR: ' },
    { type: 'link', destination: pull },
    { type: 'text', value: '（分支 ' },
    { type: 'inlineCode', value: 'feat/session-search' },
    { type: 'text', value: '）' },
  ]);
  expect(inlines(`**${docs}**（` + '`npm install`' + '，*详见说明*）')).toMatchObject([
    { type: 'strong', children: [{ type: 'link', destination: docs }] },
    { type: 'text', value: '（' },
    { type: 'inlineCode', value: 'npm install' },
    { type: 'text', value: '，' },
    { type: 'emphasis', children: [{ type: 'text', value: '详见说明' }] },
    { type: 'text', value: '）' },
  ]);
  expect(inlines(docs + '（`npm install`，**推荐**）')).toMatchObject([
    { type: 'link', destination: docs },
    { type: 'text', value: '（' },
    { type: 'inlineCode', value: 'npm install' },
    { type: 'text', value: '，' },
    { type: 'strong', children: [{ type: 'text', value: '推荐' }] },
    { type: 'text', value: '）' },
  ]);
  expect(inlines(`${docs}（$x^2$）`)).toMatchObject([
    { type: 'link', destination: docs },
    { type: 'text', value: '（' },
    { type: 'inlineMath', value: 'x^2' },
    { type: 'text', value: '）' },
  ]);
});

it.each(['*', '_', '~', '.*!?:;,'])('leaves the trailing %s outside a bare link before prose', marker => {
  const url = 'https://docs.example.org/search?q=release';
  const link = { type: 'link', destination: url, children: [{ type: 'text', value: url }] };
  expect(inlines(url + marker + ' next')).toMatchObject([
    link, { type: 'text', value: marker + ' next' },
  ]);
  expect(inlines(url + marker + '（说明）')).toMatchObject([
    link, { type: 'text', value: marker + '（说明）' },
  ]);
});

it('keeps trailing markers outside a bare link produced by the GFM fallback', () => {
  const url = 'https://docs.example.org/search?q=release';
  const [prefix, link, ...prose] = inlines('[see ' + url + '*_~（说明）');
  expect([prefix, link]).toMatchObject([
    { type: 'text', value: '[see ' },
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
  ]);
  const text = prose.filter(node => node.type === 'text');
  expect(text).toHaveLength(prose.length);
  expect(text.map(node => node.value).join('')).toBe('*_~（说明）');
});

it('keeps the native GFM fallback before whitespace', () => {
  const url = 'https://docs.example.org/search?q=release*';
  expect(inlines('[see ' + url + ' next')).toMatchObject([
    { type: 'text', value: '[see ' },
    { type: 'link', destination: url },
    { type: 'text', value: ' next' },
  ]);
});

it('leaves a Markdown closer and a sentence period outside the URL', () => {
  const url = 'https://docs.example.org/install';
  expect(inlines(`**See ${url}**.（说明）`)).toMatchObject([
    { type: 'strong', children: [
      { type: 'text', value: 'See ' },
      { type: 'link', destination: url },
    ] },
    { type: 'text', value: '.（说明）' },
  ]);
});

it('keeps unmatched ASCII closing punctuation outside the link', () => {
  const url = 'https://docs.example.org/install';
  expect(inlines(url + ')*（说明）')).toMatchObject([
    { type: 'link', destination: url },
    { type: 'text', value: ')*（说明）' },
  ]);
});

it('treats a trailing named character reference as GFM link punctuation', () => {
  const url = 'https://docs.example.org/install';
  expect(inlines(url + '&amp;（说明）')).toMatchObject([
    { type: 'link', destination: url },
    { type: 'text', value: '&（说明）' },
  ]);
});

it('lets native Markdown close strong text with a leftover star outside the link', () => {
  const url = 'https://docs.example.org/search?q=release';
  expect(inlines(`**${url}***（说明）`)).toMatchObject([
    { type: 'strong', children: [{ type: 'link', destination: url, children: [{ type: 'text', value: url }] }] },
    { type: 'text', value: '*（说明）' },
  ]);
});

it.each(['`topic`', '\\`topic\\`'])('preserves %s inside the URL before Unicode punctuation', suffix => {
  const url = 'https://docs.example.org/install' + suffix;
  expect(inlines(url + '（说明）')).toMatchObject([
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '（说明）' },
  ]);
});

it('parses code and strong text after a space or explicit link', () => {
  const url = 'https://docs.example.org/install';
  const markup = [
    { type: 'inlineCode', value: 'npm install' },
    { type: 'text', value: ' ' },
    { type: 'strong', children: [{ type: 'text', value: '推荐' }] },
  ];
  expect(inlines(url + ' `npm install` **推荐**')).toMatchObject([
    { type: 'link', destination: url },
    { type: 'text', value: ' ' },
    ...markup,
  ]);
  expect(inlines(`[安装](${url})` + '`npm install` **推荐**')).toMatchObject([
    { type: 'link', destination: url, children: [{ type: 'text', value: '安装' }] },
    ...markup,
  ]);
});

it('keeps the native GFM start contexts for WWW and HTTP links', () => {
  const embeddedWww = 'build9www.docs.example.org/path（说明）';
  expect(inlines(embeddedWww)).toMatchObject([{ type: 'text', value: embeddedWww }]);
  const url = 'https://docs.example.org/path';
  expect(inlines(`build9${url}（说明）`)).toMatchObject([
    { type: 'text', value: 'build9' },
    { type: 'link', destination: url },
    { type: 'text', value: '（说明）' },
  ]);
});

it.each(['，', '𐩐'])('links a WWW address after the Unicode punctuation %s', separator => {
  expect(inlines(docs + separator + www + '。说明')).toMatchObject([
    { type: 'link', destination: docs },
    { type: 'text', value: separator },
    { type: 'link', destination: `http://${www}`, position: { start: { offset: docs.length + separator.length } } },
    { type: 'text', value: '。说明' },
  ]);
});

it('uses the same matching for adjacent URLs in the GFM text fallback', () => {
  const url = 'https://docs.example.com/install';
  expect(inlines(`[see ${url}，${www}（` + '`topic`' + '）')).toMatchObject([
    { type: 'text', value: '[see ' },
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '，' },
    { type: 'link', destination: `http://${www}`, children: [{ type: 'text', value: www }] },
    { type: 'text', value: '（' },
    { type: 'inlineCode', value: 'topic' },
    { type: 'text', value: '）' },
  ]);
});

it('links an internationalized domain after another URL in the GFM fallback', () => {
  const first = 'https://docs.example.org/install';
  const second = 'https://例子.测试/指南';
  expect(inlines(`[see ${first}，${second}。说明`)).toMatchObject([
    { type: 'text', value: '[see ' },
    { type: 'link', destination: first },
    { type: 'text', value: '，' },
    { type: 'link', destination: second, children: [{ type: 'text', value: second }] },
    { type: 'text', value: '。说明' },
  ]);
});

it.each(['', '\uFEFF'])('keeps native source spans across CRLF and emoji (leading BOM %j)', bom => {
  const prefix = '📎\r\nSee 🧭 ';
  const source = bom + prefix + docs + '。详见';
  const [link, text] = inlines(source).slice(-2);
  const position = {
    start: { line: 2, column: 8, offset: prefix.length }, end: { offset: prefix.length + docs.length },
  };
  expect(link).toMatchObject({ type: 'link', position, children: [{ position }] });
  expect(text?.position.start.offset).toBe(prefix.length + docs.length);
});

it('keeps adjacent links separate on a long line', () => {
  const pairs = [
    { type: 'link', destination: docs }, { type: 'text', value: '，' },
    { type: 'link', destination: `http://${www}` }, { type: 'text', value: '。' },
  ];
  expect(inlines(`${docs}，${www}。`.repeat(256)))
    .toMatchObject(Array.from({ length: 256 }, () => pairs).flat());
});

it.each([
  `[说明](${deliberate})`,
  `<${deliberate}>`,
  `[说明][ref]\n\n[ref]: ${deliberate}`,
])('preserves the explicit destination in %s', source => {
  expect(inlines(source)).toMatchObject([{ type: 'link', destination: deliberate }]);
});

it('preserves literal trailing markers in explicit destinations', () => {
  const url = 'https://docs.example.org/search?q=release*_~';
  for (const source of [`<${url}>`, `[说明](${url})`]) {
    expect(inlines(source + '（说明）')).toMatchObject([
      { type: 'link', destination: url }, { type: 'text', value: '（说明）' },
    ]);
  }
});

it('keeps labels, image alt text and code in their Markdown contexts', () => {
  expect(inlines(`[https://docs.example.com/*install*（说明）](/guide) ${docs}，继续`)).toMatchObject([
    { type: 'link', destination: '/guide', children: [
      { type: 'text', value: 'https://docs.example.com/' },
      { type: 'emphasis', children: [{ type: 'text', value: 'install' }] },
      { type: 'text', value: '（说明）' },
    ] },
    { type: 'text', value: ' ' },
    { type: 'link', destination: docs },
    { type: 'text', value: '，继续' },
  ]);
  expect(inlines(`![图 **说明** ${docs}（备注）](${deliberate})`)).toMatchObject([
    { type: 'image', alt: '图 说明 https://docs.example.com/documentation（备注）', destination: deliberate },
  ]);
  expect(inlines('`' + docs + '（备注）`')).toMatchObject([{ type: 'inlineCode', value: docs + '（备注）' }]);
  expect(blocks('```md\n' + docs + '（备注）\n```')).toMatchObject([{ type: 'code', value: docs + '（备注）' }]);
});

it('keeps GFM email links and leaves other bare schemes and fuzzy domains alone', () => {
  const prose = ' ftp://example.org example.org';
  expect(inlines(`user@example.org${prose}`)).toMatchObject([
    { type: 'link', destination: 'mailto:user@example.org' },
    { type: 'text', value: prose },
  ]);
  expect(inlines('[see user@example.org')).toMatchObject([
    { type: 'text', value: '[see ' },
    { type: 'link', destination: 'mailto:user@example.org' },
  ]);
});

it.each([
  ['**', 'strong'],
  ['*', 'emphasis'],
  ['~~', 'delete'],
  ['__', 'strong'],
])('preserves ordinary Markdown %s around a bare link', (marker, type) => {
  const url = 'https://example.org/path';
  const formattedLink = {
    type, children: [{ type: 'link', destination: url, children: [{ type: 'text', value: url }] }],
  };
  expect(inlines(marker + url + marker)).toMatchObject([formattedLink]);
  expect(inlines(marker + url + marker + '（说明）')).toMatchObject([
    formattedLink, { type: 'text', value: '（说明）' },
  ]);
});

it.each([
  ['**', 'strong'],
  ['*', 'emphasis'],
  ['__', 'strong'],
  ['~~', 'delete'],
])('closes %s after text and a bare link', (marker, type) => {
  const url = 'https://docs.example.org/install';
  const source = marker + 'See ' + url + marker;
  const formatted = { type, children: [
    { type: 'text', value: 'See ' },
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
  ] };
  expect(inlines(source)).toMatchObject([formatted]);
  expect(inlines(source + '（说明）')).toMatchObject([formatted, { type: 'text', value: '（说明）' }]);
});

it('keeps bare links separate on a line with repeated formatting and trailing delimiters', () => {
  const url = 'https://docs.example.org/search?q=release';
  const count = 256;
  const children = inlines('__Title__ ' + `**bold** ${url}_，`.repeat(count));
  expect(children[0]).toMatchObject({ type: 'strong', children: [{ type: 'text', value: 'Title' }] });
  expect(children.filter(node => node.type === 'strong')).toHaveLength(count + 1);
  expect(children.filter(node => node.type === 'link')).toMatchObject(
    Array.from({ length: count }, () => ({ destination: url })),
  );
});

it('closes an outer wrapper after completed inline nodes and preserves URL offsets', () => {
  const url = 'https://docs.example.org/search?q=release';
  const prefix = '📎\r\n**See *example* and [*guide*](/guide) or ';
  expect(inlines('\uFEFF' + prefix + url + '**（说明）')).toMatchObject([
    { type: 'text', value: '📎\r\n' },
    { type: 'strong', children: [
      { type: 'text', value: 'See ' },
      { type: 'emphasis', children: [{ type: 'text', value: 'example' }] },
      { type: 'text', value: ' and ' },
      { type: 'link', destination: '/guide', children: [
        { type: 'emphasis', children: [{ type: 'text', value: 'guide' }] },
      ] },
      { type: 'text', value: ' or ' },
      { type: 'link', destination: url, position: {
        start: { line: 2, offset: prefix.length },
        end: { offset: prefix.length + url.length },
      } },
    ] },
    { type: 'text', value: '（说明）' },
  ]);
});

it('keeps URL credentials intact before Chinese punctuation', () => {
  const url = 'https://u:p@example.org/path';
  expect(inlines(url + '（说明）')).toMatchObject([
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '（说明）' },
  ]);
});

it('keeps a bare URL with underscores inside its table cell', () => {
  expect(blocks(`| Website | Text |\n| --- | --- |\n| ${docs}（说明）|next |`)).toMatchObject([{
    type: 'table', children: [
      { type: 'tableRow' },
      { type: 'tableRow', children: [
        { type: 'tableCell', children: [{ type: 'link', destination: docs }, { type: 'text', value: '（说明）' }] },
        { type: 'tableCell', children: [{ type: 'text', value: 'next' }] },
      ] },
    ],
  }]);
});
