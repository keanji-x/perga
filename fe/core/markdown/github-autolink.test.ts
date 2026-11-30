import { expect, it } from 'vitest';
import { parse } from './public.js';

const pull = 'https://github.com/keanji-x/perga/pull/301';
const issue = 'https://github.com/keanji-x/perga/issues/42';

function inlines(source: string) {
  const result = parse(source);
  const paragraph = result.status === 'ready' ? result.value.children[0] : undefined;
  if (paragraph?.type !== 'paragraph') throw new Error('Expected a parsed paragraph');
  return paragraph.children;
}

it.each([
  ['', pull, '（分支 '],
  ['', pull, '（分支'],
  ['\uFEFF', pull, '（分支'],
  ['[see ', pull, '（分支 '],
  ['（', pull, '）'],
  ['$x$ ', issue, '，分支'],
])('ends a GitHub bare link before adjacent prose (%s%s%s)', (prefix, url, note) => {
  const children = inlines(prefix + url + note + '`topic`）');
  const linkIndex = children.findIndex(child => child.type === 'link');
  expect(children[linkIndex]).toMatchObject({
    type: 'link', destination: url, children: [{ type: 'text', value: url }],
  });
  expect(children.slice(linkIndex + 1)).toContainEqual(expect.objectContaining({ type: 'inlineCode', value: 'topic' }));
  const tail = children.slice(linkIndex + 1).map(child => 'value' in child ? child.value : '').join('');
  expect(tail).toBe(note + 'topic）');
});

it('keeps the link and prose source offsets on either side of the punctuation', () => {
  const prefix = '📎\r\nSee ';
  const note = '。详见';
  const [link, text] = inlines(prefix + pull + note).slice(-2);
  expect(link?.position).toEqual({
    start: { line: 2, column: 5, offset: prefix.length }, end: { offset: prefix.length + pull.length },
  });
  expect(text?.position.start.offset).toBe(prefix.length + pull.length);
});

it('keeps adjacent links separate on a long line', () => {
  const count = 128;
  const pair = [{ type: 'link', destination: pull }, { type: 'text', value: '，' }];
  expect(inlines(`${pull}，`.repeat(count))).toMatchObject(Array.from({ length: count }, () => pair).flat());
});

it.each([
  [`[${pull}（说明）](${pull}（说明）)`, `${pull}（说明）`],
  [`<${pull}（说明）>`, `${pull}（说明）`],
  [`[说明][pr]\n\n[pr]: ${pull}（说明）`, `${pull}（说明）`],
  [`${pull}?q=测试（中文）#note`, `${pull}?q=测试（中文）#note`],
  [`${pull}%EF%BC%88test`, `${pull}%EF%BC%88test`],
  ['https://github.com/keanji-x/perga/tree/42（分支）', 'https://github.com/keanji-x/perga/tree/42（分支）'],
  ['https://example.org/wiki/条目（消歧义）', 'https://example.org/wiki/条目（消歧义）'],
  [`[See ${pull}（说明）](/guide)`, '/guide'],
])('preserves the destination of %s', (source, url) => {
  const links = inlines(source).filter(child => child.type === 'link');
  expect(links.map(link => link.destination)).toEqual([url]);
});

it('preserves a bare URL spelling inside inline code', () => {
  expect(inlines('`' + pull + '（备注）`')).toMatchObject([{ type: 'inlineCode', value: pull + '（备注）' }]);
});
