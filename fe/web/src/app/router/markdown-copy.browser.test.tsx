import { cleanup, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '../../styles/entry.css';
import { OutgoingMessage } from '../../features/chat/thread/outgoing-message.tsx';
import { Reply } from '../../features/chat/thread/reply.tsx';
import { ReportDocument } from '../../features/report/document/public.tsx';
import { ComposerInput } from '../../ui/composer/input.tsx';
import { MathCopy } from '../../ui/markdown/public.tsx';
import { WorkspaceMarkdownDocument } from './use-track-file-viewer.tsx';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionInput, sessionItem, sessionReply } from './conversation-session-data.ts';

afterEach(cleanup);

const quote = '> The **area** is $s^2$ and the side is $s$.';

function select(range: Range) {
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function copyEvent(target: EventTarget, range: Range) {
  select(range);
  const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
  target.dispatchEvent(event);
  return event;
}

it.each([
  ['reply', <Reply text={quote} imageFiles={null} />],
  ['Report block', <ReportDocument report={{ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
    { id: 'geometry', kind: 'prose', payload: { markdown: quote } },
  ] }} empty={null} />],
  ['Markdown file preview', <WorkspaceMarkdownDocument text={quote} basePath="docs" />],
] as const)('pastes a selection from a %s into the composer with editable TeX', async (_name, source) => {
  const change = vi.fn();
  const { container, getByRole } = render(<>
    <MathCopy />
    {source}
    <ComposerInput label="Message" placeholder="" value="" onChange={change} onSubmit={() => {}} />
  </>);
  const paragraph = container.querySelector('blockquote p')!;
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  await userEvent.click(paragraph);
  select(range);
  await userEvent.keyboard('{Control>}c{/Control}');
  const editor = getByRole('textbox', { name: 'Message' });
  let html = '';
  editor.addEventListener('paste', event => { html = event.clipboardData!.getData('text/html'); }, { once: true });
  await userEvent.click(editor);
  await userEvent.keyboard('{Control>}v{/Control}');
  expect(change).toHaveBeenLastCalledWith('The area is $s^2$ and the side is $s$.');
  const rich = new DOMParser().parseFromString(html, 'text/html');
  expect(rich.querySelector('strong')?.textContent).toBe('area');
  expect(rich.body.textContent).toBe('The area is $s^2$ and the side is $s$.');
  expect(rich.querySelector('math, [data-nc-math], [style]')).toBeNull();
});

it('copies rendered math from a reply in the app router and sends editable plain text', async () => {
  const session = 'daily-planner';
  const expected = 'The area is $s^2$ and the side is $s$.';
  let submitted = '';
  const fixture = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    if (request.method !== 'POST' || request.path !== `/api/v1/sessions/${session}/messages`) return undefined;
    submitted = (request.body as { content: string }).content;
    fixture.items.get(session)!.push(sessionItem(session, 2, submitted, 'user'));
    return sessionReply(sessionInput(session));
  } });
  fixture.items.set(session, [sessionItem(session, 1, quote)]);
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  const paragraph = (await screen.findByText('area', { selector: 'strong' })).closest('p')!;
  await userEvent.click(paragraph);
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  select(range);
  await userEvent.keyboard('{Control>}c{/Control}');
  const editor = page.getByRole('combobox', { name: 'Message' });
  await editor.click();
  await userEvent.keyboard('{Control>}v{/Control}{Enter}');
  await expect.poll(() => submitted).toBe(expected);
  const sent = document.querySelector('[data-nc-turn="you"], [data-nc-turn="unknown"], [data-nc-turn="human"]')!;
  expect(sent).toBeVisible();
  expect(sent.textContent).toBe(expected);
  expect(sent.querySelector('math, [data-nc-math]')).toBeNull();
});

it('preserves TeX when copying across multiple Report blocks', () => {
  const { container } = render(<>
    <MathCopy />
    <ReportDocument report={{ pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
      { id: 'b1', kind: 'prose', payload: { markdown: 'First block $r-1$.' } },
      { id: 'b2', kind: 'prose', payload: { markdown: 'Second block $B_{r-1}$.' } },
    ] }} empty={null} />
  </>);
  const [first, second] = container.querySelectorAll('p');
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(second, second.childNodes.length);
  const event = copyEvent(first, range);
  expect(event.defaultPrevented).toBe(true);
  expect(event.clipboardData!.getData('text/plain')).toBe('First block $r-1$.\n\nSecond block $B_{r-1}$.');
});

it('preserves TeX when copying across multiple chat replies and portals', () => {
  const { container } = render(<>
    <MathCopy />
    <Reply text="First reply $x^2$." imageFiles={null} />
    <Reply text="Second reply $y^2$." imageFiles={null} />
    {createPortal(<div data-testid="portal-math"><Reply text="Portal $z^2$." imageFiles={null} /></div>, document.body)}
  </>);
  const [first, second] = container.querySelectorAll('p');
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(second, second.childNodes.length);
  const event = copyEvent(first, range);
  expect(event.defaultPrevented).toBe(true);
  expect(event.clipboardData!.getData('text/plain')).toBe('First reply $x^2$.\n\nSecond reply $y^2$.');

  const portal = document.querySelector('[data-testid="portal-math"]')!;
  const portalRange = document.createRange();
  portalRange.selectNodeContents(portal);
  expect(copyEvent(portal, portalRange).clipboardData!.getData('text/plain')).toBe('Portal $z^2$.');
});

it('retains paragraphs, hard breaks and list items around formulas', () => {
  const source = 'Start $x$.\n\nNext  \nline.\n\n- One\n- Two';
  const { container } = render(<><MathCopy /><Reply text={source} imageFiles={null} /></>);
  const root = container.firstElementChild!;
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(copyEvent(root, range).clipboardData!.getData('text/plain')).toBe(
    'Start $x$.\n\nNext\nline.\n\nOne\nTwo');
});

it('retains table cell and row separators for full and partial table selections with math', () => {
  const source = '| Shape | Area |\n| --- | --- |\n| Square | $s^2$ |';
  const { container } = render(<><MathCopy /><Reply text={source} imageFiles={null} /></>);
  const table = container.querySelector('table')!;
  const fullRange = document.createRange();
  fullRange.selectNodeContents(table);
  expect(copyEvent(table, fullRange).clipboardData!.getData('text/plain')).toBe('Shape\tArea\nSquare\t$s^2$');

  const row = container.querySelectorAll('tr')[1];
  const rowRange = document.createRange();
  rowRange.selectNodeContents(row);
  expect(copyEvent(row, rowRange).clipboardData!.getData('text/plain')).toBe('Square\t$s^2$');
});

it('copies an entire display formula from a partial selection and preserves its endpoints', () => {
  const { container, getByText } = render(<><MathCopy /><Reply text={'$$\n\\sqrt{y+z}\n$$'} imageFiles={null} /></>);
  const symbol = getByText('y', { selector: 'span' }).firstChild!;
  const range = document.createRange();
  range.selectNodeContents(symbol);
  const event = copyEvent(container.firstElementChild!, range);
  expect(event.clipboardData!.getData('text/plain')).toBe('$$\n\\sqrt{y+z}\n$$');
  expect(event.clipboardData!.getData('text/html')).not.toContain('white-space');
  expect(event.clipboardData!.getData('text/html')).not.toContain('data-nc-math');
  expect(document.getSelection()!.getRangeAt(0)).toBe(range);
  expect(range.startContainer).toBe(symbol);
  expect(range.endContainer).toBe(symbol);
});

it('does not pull unselected adjacent formulas at zero-length range boundaries', () => {
  const { container } = render(<><MathCopy /><Reply text={'Alpha $a$ beta\n\n$$\nx=1\n$$'} imageFiles={null} /></>);
  const paragraph = container.querySelector('p')!;
  const inlineFormula = container.querySelector('[data-nc-math="inline"]')!;
  const displayFormula = container.querySelector('[data-nc-math="display"]')!;

  // End boundary at offset 0 of a following display formula should not include it.
  const toDisplayStart = document.createRange();
  toDisplayStart.setStart(paragraph, 0);
  toDisplayStart.setEnd(displayFormula, 0);
  expect(copyEvent(paragraph, toDisplayStart).clipboardData!.getData('text/plain')).toBe('Alpha $a$ beta');

  // Start boundary at the end of a preceding inline formula should not include it.
  const trailingText = paragraph.lastChild!;
  const fromInlineEnd = document.createRange();
  fromInlineEnd.setStart(inlineFormula, inlineFormula.childNodes.length);
  fromInlineEnd.setEnd(trailingText, trailingText.textContent!.length);
  expect(copyEvent(paragraph, fromInlineEnd).defaultPrevented).toBe(false);
});

it.each([
  ['Suppose $$a+\nb$$ is finite.', 'Suppose $$a+\nb$$ is finite.'],
  ['Apply $$ a+b$$ here.', 'Apply $$ a+b$$ here.'],
  ['Price $$x+\\text{\\$5}$$ today.', 'Price $$x+\\text{\\$5}$$ today.'],
  ['Cost $$ 100\\$ $$ here.', 'Cost $$ 100\\$ $$ here.'],
  ['$$\nA=b % base\n\\times h / 2\n$$', '$$\nA=b % base\n\\times h / 2\n$$'],
  ['$$\nx=1\n$$\n\n$$\ny=2\n$$\n\nEnd.', '$$\nx=1\n$$\n$$\ny=2\n$$\n\nEnd.'],
] as const)('formats special math delimiters and multiline TeX cleanly for %j', (markdown, expected) => {
  const { container } = render(<><MathCopy /><Reply text={markdown} imageFiles={null} /></>);
  const root = container.firstElementChild!;
  const range = document.createRange();
  range.selectNodeContents(root);
  expect(copyEvent(root, range).clipboardData!.getData('text/plain')).toBe(expected);
});

it('excludes collapsed details bodies (including formulas inside them) when copying across them', () => {
  const { container } = render(<>
    <MathCopy />
    <div data-testid="wrap">
      <Reply text="Before $a$." imageFiles={null} />
      <details><summary>Hidden section</summary><Reply text="Secret $c$ detail" imageFiles={null} /></details>
      <Reply text="After $b$." imageFiles={null} />
    </div>
  </>);
  const wrap = container.querySelector('[data-testid="wrap"]')!;
  const range = document.createRange();
  range.selectNodeContents(wrap);
  const plain = copyEvent(wrap, range).clipboardData!.getData('text/plain');
  expect(plain).toContain('Before $a$.');
  expect(plain).toContain('After $b$.');
  expect(plain).not.toContain('Secret');
  expect(plain).not.toContain('$c$');
});

it('leaves non-math selections, editable inputs, contenteditable text targets and editor-handled copies to the browser', () => {
  const { container } = render(<>
    <MathCopy />
    <Reply text={'Plain text.\n\nMath $y$.'} imageFiles={null} />
    <textarea defaultValue="echo $HOME/$USER" />
    <div contentEditable suppressContentEditableWarning>Editable text</div>
  </>);
  const [plain, math] = container.querySelectorAll('p');
  const range = document.createRange();
  range.selectNodeContents(plain);
  expect(copyEvent(plain, range).defaultPrevented).toBe(false);

  const textarea = container.querySelector('textarea')!;
  range.selectNodeContents(math);
  expect(copyEvent(textarea, range).defaultPrevented).toBe(false);

  const editableText = container.querySelector('[contenteditable]')!.firstChild!;
  range.selectNodeContents(math);
  expect(copyEvent(editableText, range).defaultPrevented).toBe(false);

  math.addEventListener('copy', event => {
    event.clipboardData!.setData('text/plain', 'Editor selection');
    event.preventDefault();
  }, { once: true });
  range.selectNodeContents(math);
  expect(copyEvent(math, range).clipboardData!.getData('text/plain')).toBe('Editor selection');
});

it('keeps sent user messages as plain text without mangling shell or code dollar signs', () => {
  const text = 'echo "$HOME/$USER" && foo($a,$b) && $s^2$';
  const { container } = render(<OutgoingMessage text={text} speaker="you" mobile={false} />);
  const sent = container.querySelector('[data-nc-turn]')!;
  expect(sent.textContent).toBe(text);
  expect(sent.querySelector('math, [data-nc-math]')).toBeNull();
});
