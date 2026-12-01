import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { language } from '@codemirror/language';
import '../../styles/entry.css';
import { ReadOnlyCode, MarkdownCode, resolveCodeLanguage, CODE_HIGHLIGHT_LIMITS } from './public.tsx';
import { MARKDOWN_CODE_HIGHLIGHT_LIMITS } from './language.ts';

afterEach(() => {
  cleanup();
  // Native selections must not refer to detached CodeMirror nodes in the next fixture.
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.theme;
});

async function codeView() {
  const element = await screen.findByRole('textbox', { name: 'Code' });
  const view = EditorView.findFromDOM(element);
  if (view === null) throw new Error('CodeMirror view missing');
  return view;
}

it('keeps unknown code as explicitly labelled plain text and copies the original bytes', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const text = '<script>danger()</script>\r\n  raw\ttext\n';
  const { container } = render(<MarkdownCode code={text} language="unknown-language" />);
  const source = container.querySelector('pre > code')!;
  expect(source.textContent).toBe(text);
  expect(source.closest('[data-nc-code-status]')?.getAttribute('data-nc-code-status')).toBe('unknown');
  expect(screen.getByText('Plain text')).toBeTruthy();
  expect(container.querySelector('[contenteditable], script')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(write.mock.calls).toEqual([[text]]);
  expect(screen.getByRole('status').textContent).toBe('Copied');
  write.mockRejectedValueOnce(new Error('Clipboard denied'));
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(screen.getByRole('status').textContent).toBe('Copy failed');
});

it('is keyboard readable and read-only without consuming the search shortcut', async () => {
  render(<ReadOnlyCode text="fn main() {}" source={{ kind: 'filename', value: 'main.rs' }} />);
  const view = await codeView();
  await waitFor(() => { expect(view.state.facet(language)?.name).toBe('rust'); });
  expect(view.state.facet(EditorState.readOnly)).toBe(true);
  expect(screen.getByText('1', { exact: true })).toBeTruthy();
  expect(view.contentDOM.getAttribute('contenteditable')).toBe('true');
  expect(view.contentDOM.getAttribute('aria-readonly')).toBe('true');
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  await userEvent.tab();
  expect(document.activeElement).toBe(view.contentDOM);
  await userEvent.keyboard('{ArrowRight}{ArrowRight}');
  expect(view.state.selection.main.head).toBe(2);
  const slash = new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(slash);
  expect(slash.defaultPrevented).toBe(false);
  await userEvent.keyboard('x{Backspace}');
  await userEvent.paste('replacement');
  expect(view.state.doc.toString()).toBe('fn main() {}');
  expect(view.dom.querySelector('[name="search"]')).toBeNull();
});

it('retains view, selection, focus and both scroll axes when the host changes theme', async () => {
  await page.viewport(900, 700);
  document.documentElement.dataset.theme = 'dark';
  const text = ('const value = "' + 'x'.repeat(250) + '";\n').repeat(120);
  render(<div style={{ width: 420 }}><ReadOnlyCode text={text} source={{ kind: 'filename', value: 'main.js' }} /></div>);
  const view = await codeView();
  await waitFor(() => { expect(view.state.facet(language)?.name).toBe('javascript'); });
  await waitFor(() => {
    expect(view.scrollDOM.scrollWidth).toBeGreaterThan(view.scrollDOM.clientWidth);
    expect(view.scrollDOM.scrollHeight).toBeGreaterThan(view.scrollDOM.clientHeight);
  });
  expect(view.dom.querySelector('[aria-hidden="true"]')).not.toBeNull();
  await measureReady(view);
  view.focus();
  view.dispatch({ selection: { anchor: 15 } });
  view.scrollDOM.scrollTop = 100;
  view.scrollDOM.scrollLeft = 80;
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(100);
  expect(view.scrollDOM.scrollLeft).toBe(80);
  await page.screenshot({ path: 'test-results/code-dark.png' });
  document.documentElement.dataset.theme = 'light';
  await waitFor(() => { expect(view.state.facet(EditorView.darkTheme)).toBe(false); });
  expect(await codeView()).toBe(view);
  expect(view.state.selection.main.head).toBe(15);
  expect(view.hasFocus).toBe(true);
  expect(view.scrollDOM.scrollTop).toBe(100);
  expect(view.scrollDOM.scrollLeft).toBe(80);
  await page.screenshot({ path: 'test-results/code-light.png' });
});

it('bounds large-file parsing, keeps all source, and virtualizes the visible lines', async () => {
  const text = 'line\n'.repeat(CODE_HIGHLIGHT_LIMITS.lines + 1);
  render(<ReadOnlyCode text={text} source={{ kind: 'filename', value: 'main.rs' }} />);
  const view = await codeView();
  expect(screen.getByText('Plain text · large file')).toBeTruthy();
  expect(view.state.doc.toString()).toBe(text);
  expect(view.state.facet(language)).toBeNull();
  await waitFor(() => { expect(view.viewport.to).toBeLessThan(text.length); });
});

it('renders a cached grammar immediately without reloading it', async () => {
  const rust = resolveCodeLanguage({ kind: 'language', value: 'rust' });
  if (rust === null) throw new Error('Rust metadata missing');
  await rust.load();
  const load = vi.spyOn(rust, 'load');
  const { container } = render(<MarkdownCode code="fn main() {}" language="rust" />);
  expect(container.querySelector('[data-nc-code-status="ready"][data-nc-code-language="rust"]')).not.toBeNull();
  expect(screen.getByText('fn').classList.contains('tok-keyword')).toBe(true);
  expect(load).not.toHaveBeenCalled();
});

it('reports a failed grammar load as plain text while preserving the source', async () => {
  const description = resolveCodeLanguage({ kind: 'language', value: 'go' });
  if (description === null) throw new Error('Go metadata missing');
  vi.spyOn(description, 'load').mockRejectedValueOnce(new Error('Chunk load failed'));
  render(<MarkdownCode code="func main() {}" language="go" />);
  await screen.findByText('Plain text · highlighting unavailable');
  const source = screen.getByText('func main() {}');
  expect(source.closest('[data-nc-code-status="unavailable"][data-nc-code-language=""]')).not.toBeNull();
  expect(source.querySelector('span')).toBeNull();
});

it('ignores a previous grammar load after the source changes', async () => {
  const swift = resolveCodeLanguage({ kind: 'language', value: 'swift' });
  if (swift === null) throw new Error('Swift metadata missing');
  const load = swift.load.bind(swift);
  let finish: (value: Awaited<ReturnType<typeof load>>) => void = () => { throw new Error('Load not started'); };
  vi.spyOn(swift, 'load').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { container, rerender } = render(<MarkdownCode code="func main() {}" language="swift" />);
  await screen.findByText('Loading Swift…');
  const source = container.querySelector('pre > code')!;
  expect(source.textContent).toBe('func main() {}');
  expect(source.querySelector('span')).toBeNull();
  rerender(<MarkdownCode code="def main(): pass" language="python" />);
  await screen.findByText('Python');
  finish(await load());
  await frame();
  expect(container.querySelector('[data-nc-code-status="ready"][data-nc-code-language="python"] pre > code')).toBe(source);
  expect(source.textContent).toBe('def main(): pass');
  expect(screen.getByText('def').classList.contains('tok-keyword')).toBe(true);
});

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

// Grammar readiness does not consume pending mount/configuration scroll snapshots.
// Establish reading positions only after CodeMirror completes its measurement.
function measureReady(view: EditorView) {
  return new Promise<void>(resolve => {
    view.requestMeasure({ read: () => null, write: () => resolve() });
  });
}

it.each([true, false])('preserves native scroll and focus as a fenced source grows (focus=%s)', async focus => {
  await page.viewport(900, 700);
  const text = 'const value = 1;\n'.repeat(100);
  const { container, rerender } = render(<MarkdownCode code={text} language="js" />);
  await screen.findByText('JavaScript');
  const pre = container.querySelector('pre')!;
  if (focus) pre.focus();
  pre.scrollTop = 100;
  expect(pre.scrollTop).toBe(100);
  rerender(<MarkdownCode code={text + 'export default value;'} language="js" />);
  await frame();
  expect(container.querySelector('pre')).toBe(pre);
  expect(pre.textContent).toBe(text + 'export default value;');
  expect(pre.scrollTop).toBe(100);
  expect(document.activeElement === pre).toBe(focus);
});

it('preserves both axes through replacements and rapid updates, and resets new sources', async () => {
  await page.viewport(900, 700);
  document.documentElement.dataset.theme = 'dark';
  const line = 'const value = "' + 'x'.repeat(250) + '";\n';
  const source = { kind: 'filename', value: 'main.js' } as const;
  const pane = (text: string, value: string = source.value, theme: 'light' | 'dark' = 'dark') =>
    <div style={{ width: 420 }}><ReadOnlyCode text={text} source={{ ...source, value }} theme={theme} /></div>;
  const { rerender } = render(pane(line.repeat(120)));
  const view = await codeView();
  await waitFor(() => { expect(view.state.facet(language)?.name).toBe('javascript'); });
  await measureReady(view);
  view.focus();
  view.dispatch({ selection: { anchor: 20, head: 40 } });
  view.scrollDOM.scrollTop = 100;
  view.scrollDOM.scrollLeft = 80;
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(100);
  expect(view.scrollDOM.scrollLeft).toBe(80);
  for (const count of [150, 60]) {
    rerender(pane(line.repeat(count)));
    await frame();
    await frame();
    expect(await codeView()).toBe(view);
    expect(view.state.doc.toString()).toBe(line.repeat(count));
    expect(view.scrollDOM.scrollTop).toBe(100);
    expect(view.scrollDOM.scrollLeft).toBe(80);
    expect(view.state.selection.main.anchor).toBe(20);
    expect(view.state.selection.main.head).toBe(40);
    expect(view.hasFocus).toBe(true);
  }
  rerender(pane(line.repeat(90)));
  view.scrollDOM.scrollTop = 160;
  view.scrollDOM.scrollLeft = 120;
  document.documentElement.dataset.theme = 'light';
  rerender(pane(line.repeat(100), source.value, 'light'));
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(160);
  expect(view.scrollDOM.scrollLeft).toBe(120);
  expect(view.state.facet(EditorView.darkTheme)).toBe(false);
  await page.screenshot({ path: 'test-results/code-growth-light.png' });
  document.documentElement.dataset.theme = 'dark';
  rerender(pane(line.repeat(110)));
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(160);
  expect(view.scrollDOM.scrollLeft).toBe(120);
  expect(view.state.selection.main.anchor).toBe(20);
  expect(view.state.selection.main.head).toBe(40);
  expect(view.hasFocus).toBe(true);
  await page.screenshot({ path: 'test-results/code-growth-dark.png' });
  rerender(pane(line.repeat(120)));
  // Reset the source before the preceding text update has been measured.
  rerender(pane(line.repeat(120), 'other.js'));
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(0);
  expect(view.scrollDOM.scrollLeft).toBe(0);
  expect(view.state.selection.main.head).toBe(0);
  expect(view.hasFocus).toBe(true);
  await measureReady(view);
  view.scrollDOM.scrollTop = 100;
  view.scrollDOM.scrollLeft = 80;
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(100);
  expect(view.scrollDOM.scrollLeft).toBe(80);
  rerender(pane('short', 'other.js'));
  await frame();
  await frame();
  expect(view.state.doc.toString()).toBe('short');
  expect(view.scrollDOM.scrollTop).toBe(0);
  expect(view.scrollDOM.scrollLeft).toBe(0);
});

it.each([true, false])('resets a changed source kind with changed text=%s', async changedText => {
  const text = 'value\n'.repeat(100);
  const { rerender } = render(<ReadOnlyCode text={text} source={{ kind: 'filename', value: 'text' }} />);
  const view = await codeView();
  await measureReady(view);
  view.dispatch({ selection: { anchor: 20, head: 30 } });
  view.scrollDOM.scrollTop = 100;
  await frame();
  await frame();
  expect(view.scrollDOM.scrollTop).toBe(100);
  rerender(<ReadOnlyCode text={changedText ? text + 'new' : text} source={{ kind: 'language', value: 'text' }} />);
  await frame();
  await frame();
  expect(await codeView()).toBe(view);
  expect(view.state.doc.toString()).toBe(changedText ? text + 'new' : text);
  expect(view.state.selection.main.anchor).toBe(0);
  expect(view.state.selection.main.head).toBe(0);
  expect(view.scrollDOM.scrollTop).toBe(0);
});

it('highlights source as text, preserves exact bytes, and follows the host palette', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const text = 'const html = "<img src=x onerror=alert(1)>";\r\n  // raw\tcomment\n';
  const { container } = render(<MarkdownCode code={text} language="js" />);
  await screen.findByText('JavaScript');
  const source = container.querySelector('[data-nc-code-status="ready"][data-nc-code-language="javascript"] pre > code')!;
  const keyword = screen.getByText('const');
  expect(keyword.classList.contains('tok-keyword')).toBe(true);
  expect(screen.getByText('"<img src=x onerror=alert(1)>"').classList.contains('tok-string')).toBe(true);
  expect(container.querySelector('img, [contenteditable]')).toBeNull();
  expect(source.textContent).toBe(text);
  expect(getComputedStyle(keyword).color).toBe('rgb(255, 123, 114)');
  document.documentElement.dataset.theme = 'light';
  expect(getComputedStyle(keyword).color).toBe('rgb(215, 58, 73)');
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(write.mock.calls).toEqual([[text]]);
});

it('keeps oversized fences as unparsed static text', () => {
  const text = 'line\n'.repeat(MARKDOWN_CODE_HIGHLIGHT_LIMITS.lines);
  const { container } = render(<MarkdownCode code={text} language="rust" />);
  expect(screen.getByText('Plain text · large file')).toBeTruthy();
  const source = container.querySelector('[data-nc-code-status="limited"][data-nc-code-language=""] pre > code')!;
  expect(source.textContent).toBe(text);
  expect(source.querySelector('span')).toBeNull();
});

it('keeps dense fences within the token-span budget with exact copying', async () => {
  const js = resolveCodeLanguage({ kind: 'language', value: 'js' })!;
  await js.load();
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  // Under the static source limits, with more than 12,000 highlighted ranges.
  const text = ('x=1;'.repeat(200) + '\r\n').repeat(25);
  const { container } = render(<MarkdownCode code={text} language="js" />);
  expect(screen.getByText('Plain text · large file')).toBeTruthy();
  const source = container.querySelector('[data-nc-code-status="limited"][data-nc-code-language=""] pre > code')!;
  expect(source.textContent).toBe(text);
  expect(source.querySelector('span')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(write).toHaveBeenCalledExactlyOnceWith(text);
});

it.each(['light', 'dark'] as const)('%s code uses one host background with transparent editor and gutters', async (theme) => {
  document.documentElement.dataset.theme = theme;
  render(<ReadOnlyCode text="const value = 1;" source={{ kind: 'filename', value: 'main.js' }} />);
  const view = await codeView();
  await waitFor(() => { expect(view.state.facet(EditorView.darkTheme)).toBe(theme === 'dark'); });
  expect(getComputedStyle(view.dom).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  expect(getComputedStyle(view.dom.querySelector('[aria-hidden="true"]')!).backgroundColor).toBe('rgba(0, 0, 0, 0)');
});
