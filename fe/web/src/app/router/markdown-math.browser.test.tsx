import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import '../../styles/entry.css';
import { ChatThread } from '../../features/chat/thread/public.tsx';
import { Reply } from '../../features/chat/thread/reply.tsx';
import { ReportDocument } from '../../features/report/document/public.tsx';

declare module 'vitest/browser' {
  interface BrowserCommands { copySelectedText(): Promise<string> }
}

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

function select(start: Node, end = start) {
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.childNodes.length);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

it('renders formulas in both conversation and report at a narrow width', () => {
  const source = 'Inline $x^2$.\n\n$$\n\\frac{1}{2}\n$$';
  const { container } = render(<div style={{ width: 320 }}>
    <Reply text={source} imageFiles={null} />
    <ReportDocument report={{ summary: '', body: source, blocks: null }} empty={<></>} />
  </div>);
  const formulas = container.querySelectorAll('math');
  expect(formulas).toHaveLength(4);
  for (const formula of formulas) {
    expect(formula.parentElement?.parentElement?.getBoundingClientRect().width).toBeGreaterThan(0);
  }
  expect(container.firstElementChild?.scrollWidth).toBeLessThanOrEqual(320);
});


it('scrolls a standalone formula with trailing horizontal whitespace inside each renderer', () => {
  const source = `$$${Array.from({ length: 40 }, () => 'x^2').join('+')}$$  \t`;
  const { container } = render(<div style={{ width: 240 }}>
    <Reply text={source} imageFiles={null} />
    <ReportDocument report={{ summary: '', body: source, blocks: null }} empty={<></>} />
  </div>);
  const displays = container.querySelectorAll<HTMLElement>('[data-nc-math-display]');
  expect(displays).toHaveLength(2);
  for (const display of displays) {
    expect(display.scrollWidth).toBeGreaterThan(display.clientWidth);
    display.scrollLeft = 30;
    expect(display.scrollLeft).toBe(30);
  }
  expect(container.firstElementChild!.scrollWidth).toBeLessThanOrEqual(240);
});

it.each(['conversation', 'report'])('copies TeX with paragraph breaks in %s', async surface => {
  const display = '$$\na % keep this line break\n+ b\n$$';
  const source = `Start with $N$ in this sentence.\n\nFollow with another paragraph.\n\n${display}\n\nEnd of the example.`;
  const { container } = render(surface === 'conversation'
    ? <Reply text={source} imageFiles={null} />
    : <ReportDocument report={{ summary: '', body: source, blocks: null }} empty={<></>} />);
  await page.getByText('End of the example.').click();
  const paragraphs = container.querySelectorAll('p');
  select(paragraphs[0], screen.getByText('End of the example.'));
  expect(await commands.copySelectedText()).toBe(source);
  expect(screen.getAllByRole('math')).toHaveLength(2);
  select(container.querySelector('[data-nc-math-display] [aria-hidden="true"]')!);
  expect(await commands.copySelectedText()).toBe(display);
  select(screen.getByText('Follow with another paragraph.'));
  expect(await commands.copySelectedText()).toBe('Follow with another paragraph.');
});

it('copies formulas when a selection spans conversation replies', async () => {
  render(<ChatThread canContinue={false} cards={{}} stalled={false}
    conversation={{ id: 'chat', provider: 'codex', trackId: 'track', title: null, kind: 'codex', state: 'idle', updatedAt: 1 }}
    turns={[{ id: 'first', author: 'agent', text: 'First example $N$.', atMs: 1 },
      { id: 'second', author: 'agent', text: 'Second example $M$.', atMs: 2 }]} />);
  await page.getByText(/Second example/).click();
  select(screen.getByText(/First example/), screen.getByText(/Second example/));
  const copied = await commands.copySelectedText();
  expect(copied).toContain('First example $N$.');
  expect(copied).toContain('Second example $M$.');
});
