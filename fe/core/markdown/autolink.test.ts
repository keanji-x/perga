import { expect, it } from 'vitest';
import { parse, type NormalizedInline } from './public.js';

const docs = 'https://docs.example.com/_documentation_';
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

function allLinks(nodes: readonly NormalizedInline[]): string[] {
  return nodes.flatMap(node => node.type === 'link' ? [node.destination]
    : 'children' in node ? allLinks(node.children) : []);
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
  [www, '：步骤', `http://${www}`],
  ['WWW.example.org/path', '；说明', 'http://WWW.example.org/path'],
  ['https://例子.测试/安装指南?版本=中文#步骤', '、参考', 'https://例子.测试/安装指南?版本=中文#步骤'],
  ['https://example.org/wiki/term_(x)?a=1,b=2#part', '！详情', 'https://example.org/wiki/term_(x)?a=1,b=2#part'],
  ['https://example.org/wiki/条目%EF%BC%88v1%EF%BC%89', '？详情', 'https://example.org/wiki/条目%EF%BC%88v1%EF%BC%89'],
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

it.each(['', '[see '])('preserves a literal URL wildcard (prefix %j)', prefix => {
  const url = 'https://docs.example.org/search?q=release*';
  expect(inlines(prefix + url + '（按前缀过滤）')).toMatchObject([
    ...(prefix ? [{ type: 'text', value: prefix }] : []),
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '（按前缀过滤）' },
  ]);
});

it('leaves the matching strong delimiters outside a URL ending in a wildcard', () => {
  const url = 'https://docs.example.org/search?q=release*';
  expect(inlines(`**${url}**（按前缀过滤）`)).toMatchObject([
    { type: 'strong', children: [{ type: 'link', destination: url, children: [{ type: 'text', value: url }] }] },
    { type: 'text', value: '（按前缀过滤）' },
  ]);
});

it.each(['**topic**', '`topic`', '\\`topic\\`'])('preserves %s in the matched bare URL', suffix => {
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

it.each(['*', '**'])('keeps a literal %s after a completed strong node', suffix => {
  const url = 'https://docs.example.org/search?q=release' + suffix;
  expect(inlines('**Bold** ' + url + '（说明）')).toMatchObject([
    { type: 'strong', children: [{ type: 'text', value: 'Bold' }] },
    { type: 'text', value: ' ' },
    { type: 'link', destination: url, children: [{ type: 'text', value: url }] },
    { type: 'text', value: '（说明）' },
  ]);
});

it('keeps a wildcard after native resolution of mixed preceding delimiters', () => {
  const url = 'https://docs.example.org/search?q=release**';
  expect(inlines('**Bold ~~crossed** marker~~ ' + url + '（说明）')).toMatchObject([
    { type: 'strong', children: [{ type: 'text', value: 'Bold ~~crossed' }] },
    { type: 'text', value: ' marker~~ ' },
    { type: 'link', destination: url },
    { type: 'text', value: '（说明）' },
  ]);
});

it('keeps long runs of literal wildcards after closed formatting', () => {
  const url = 'https://docs.example.org/search?q=release**';
  const count = 256;
  const children = inlines('**Bold** ' + (url + '，').repeat(count));
  expect(children.slice(0, 2)).toMatchObject([
    { type: 'strong', children: [{ type: 'text', value: 'Bold' }] },
    { type: 'text', value: ' ' },
  ]);
  const pair = [{ type: 'link', destination: url }, { type: 'text', value: '，' }];
  expect(children.slice(2)).toMatchObject(Array.from({ length: count }, () => pair).flat());
});

it.each([
  ['_tag', '**', 'strong'],
  ['**tag', '*', 'emphasis'],
])('keeps completed formatting and wildcard URLs after repeated %s', (tag, marker, type) => {
  const url = 'https://docs.example.org/search?q=release*';
  const count = 256;
  const unit = `${tag} ${marker}bold${marker} ${url}，`;
  const children = inlines(unit.repeat(count));
  expect(children.filter(node => node.type === type)).toMatchObject(
    Array.from({ length: count }, () => ({ children: [{ type: 'text', value: 'bold' }] })),
  );
  expect(children.filter(node => node.type === 'link')).toMatchObject(
    Array.from({ length: count }, () => ({ destination: url })),
  );
});

it.each(['', '__Title__ '])('keeps literal underscore URLs among repeated star delimiters (%j prefix)', prefix => {
  const url = 'https://docs.example.org/search?q=release_';
  const count = 256;
  const children = inlines(prefix + `*tag a**b ${url}，`.repeat(count));
  if (prefix) expect(children[0]).toMatchObject({ type: 'strong', children: [{ type: 'text', value: 'Title' }] });
  expect(allLinks(children)).toEqual(Array<string>(count).fill(url));
});

it.each([
  ['*', 'emphasis'],
  ['__', 'strong'],
])('retains %s openers across URLs until one can close them', (marker, type) => {
  const url = 'https://docs.example.org/path';
  expect(inlines(`${marker}See ${url}_，${url}${marker}（说明）`)).toMatchObject([
    { type, children: [
      { type: 'text', value: 'See ' },
      { type: 'link', destination: url + '_' },
      { type: 'text', value: '，' },
      { type: 'link', destination: url },
    ] },
    { type: 'text', value: '（说明）' },
  ]);
});

it('discards an unmatched delimiter inside a completed wrapper', () => {
  const url = 'https://docs.example.org/install';
  const literal = 'https://docs.example.org/path_';
  expect(inlines(`*See _tag ${url}*，${literal}。说明`)).toMatchObject([
    { type: 'emphasis', children: [{ type: 'text', value: 'See _tag ' }, { type: 'link', destination: url }] },
    { type: 'text', value: '，' },
    { type: 'link', destination: literal },
    { type: 'text', value: '。说明' },
  ]);
});

it('closes an outer wrapper after completed inline nodes while preserving the URL wildcard and offsets', () => {
  const url = 'https://docs.example.org/search?q=release*';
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
