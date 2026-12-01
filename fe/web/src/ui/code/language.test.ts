import { EditorState } from '@codemirror/state';
import { expect, it } from 'vitest';
import { resolveCodeLanguage, exceedsCodeHighlightLimits, CODE_HIGHLIGHT_LIMITS } from './public.tsx';
import { MARKDOWN_CODE_HIGHLIGHT_LIMITS } from './language.ts';

it.each([
  ['main.rs', 'Rust'], ['main.js', 'JavaScript'], ['main.cjs', 'JavaScript'], ['main.mjs', 'JavaScript'],
  ['main.ts', 'TypeScript'], ['main.cts', 'TypeScript'], ['main.mts', 'TypeScript'],
  ['main.jsx', 'JSX'], ['main.tsx', 'TSX'], ['main.py', 'Python'], ['main.go', 'Go'],
  ['main.java', 'Java'], ['main.json', 'JSON'], ['main.md', 'Markdown'], ['main.markdown', 'Markdown'],
  ['main.css', 'CSS'], ['main.html', 'HTML'], ['main.toml', 'TOML'], ['main.yaml', 'YAML'],
  ['main.yml', 'YAML'], ['main.sh', 'Shell'], ['main.bash', 'Shell'], ['main.zsh', 'Shell'],
  ['/repo/Dockerfile', 'Dockerfile'], ['/repo/PKGBUILD', 'Shell'], ['/repo/main.TSX', 'TSX'],
  ['C:\\repo\\main.rs', 'Rust'],
])('resolves supported filename %s through loadable metadata', async (value, name) => {
  const description = resolveCodeLanguage({ kind: 'filename', value });
  expect(description?.name).toBe(name);
  const support = await description?.load();
  expect(support?.language).toBeDefined();
});

it.each([
  ['rust', 'Rust'], ['JS', 'JavaScript'], ['ecmascript', 'JavaScript'], ['node', 'JavaScript'],
  ['ts', 'TypeScript'], [' JSX ', 'JSX'], ['tsx', 'TSX'], ['python', 'Python'],
  ['bash', 'Shell'], ['sh', 'Shell'], ['zsh', 'Shell'], ['yml', 'YAML'],
])('resolves declared language alias %s', (value, name) => {
  expect(resolveCodeLanguage({ kind: 'language', value })?.name).toBe(name);
});

it('keeps filename extensions and strict language labels in separate namespaces', () => {
  expect(resolveCodeLanguage({ kind: 'filename', value: 'main.cjs' })?.name).toBe('JavaScript');
  expect(resolveCodeLanguage({ kind: 'language', value: 'cjs' })).toBeNull();
  expect(resolveCodeLanguage({ kind: 'language', value: 'unknown-javascript-label' })).toBeNull();
  expect(resolveCodeLanguage({ kind: 'filename', value: '/folder.rs/README' })).toBeNull();
  expect(resolveCodeLanguage({ kind: 'filename', value: 'unknown.xyz123' })).toBeNull();
});

it.each([CODE_HIGHLIGHT_LIMITS, MARKDOWN_CODE_HIGHLIGHT_LIMITS])('bounds source with limits %j', limits => {
  expect(exceedsCodeHighlightLimits('fn main() {}', limits)).toBe(false);
  expect(exceedsCodeHighlightLimits('x'.repeat(limits.lineLength), limits)).toBe(false);
  expect(exceedsCodeHighlightLimits('x'.repeat(limits.lineLength + 1), limits)).toBe(true);
  expect(exceedsCodeHighlightLimits('\n'.repeat(limits.lines - 1), limits)).toBe(false);
  expect(exceedsCodeHighlightLimits('\n'.repeat(limits.lines), limits)).toBe(true);
  const line = 'x'.repeat(1023) + '\n';
  expect(exceedsCodeHighlightLimits(line.repeat(limits.characters / 1024), limits)).toBe(false);
  expect(exceedsCodeHighlightLimits(line.repeat(limits.characters / 1024) + 'x', limits)).toBe(true);
});

it('uses the editor CR, LF and CRLF boundaries for the line budget', () => {
  for (const separator of ['\r', '\n', '\r\n']) {
    const text = ('x' + separator).repeat(CODE_HIGHLIGHT_LIMITS.lines);
    expect(EditorState.create({ doc: text }).doc.lines).toBe(CODE_HIGHLIGHT_LIMITS.lines + 1);
    expect(exceedsCodeHighlightLimits(text)).toBe(true);
  }
});

it('uses the editor CR, LF and CRLF boundaries for the individual line budget', () => {
  for (const separator of ['\r', '\n', '\r\n']) {
    const text = 'x'.repeat(CODE_HIGHLIGHT_LIMITS.lineLength) + separator;
    expect(EditorState.create({ doc: text }).doc.line(1).length).toBe(CODE_HIGHLIGHT_LIMITS.lineLength);
    expect(exceedsCodeHighlightLimits(text)).toBe(false);
  }
});

it('keeps inherited object keys out of filename metadata supplements', () => {
  for (const value of ['main.constructor', 'main.__proto__', 'main.toString']) {
    expect(resolveCodeLanguage({ kind: 'filename', value })).toBeNull();
  }
});
