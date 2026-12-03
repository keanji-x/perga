import { useLayoutEffect, useRef, type ComponentProps } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { RetainedPortal } from './public.tsx';

afterEach(cleanup);

function Editor() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { ref.current?.focus(); }, []);
  return <div ref={ref} contentEditable suppressContentEditableWarning role="textbox" aria-label="Draft">Retained draft</div>;
}

function setup() {
  render(<>
    <button>Companion</button>
    <div data-testid="first" />
    <div data-testid="second" />
    <dialog aria-label="Source dialog"><button>Source control</button><div data-testid="source" /></dialog>
    <dialog aria-label="Target dialog"><button>Target control</button><div data-testid="target" /></dialog>
  </>);
  return {
    companion: screen.getByRole('button', { name: 'Companion' }),
    first: screen.getByTestId('first'),
    second: screen.getByTestId('second'),
    source: screen.getByTestId('source'),
    target: screen.getByTestId('target'),
  };
}

function mount(destination: HTMLElement) {
  type Options = Partial<Pick<ComponentProps<typeof RetainedPortal>, 'active' | 'mounted' | 'preserveFocus'>>;
  const portal = (slot: HTMLElement | null, options?: Options) =>
    <RetainedPortal destination={slot} active {...options}><Editor /></RetainedPortal>;
  const view = render(portal(destination));
  return {
    editor: screen.getByRole('textbox', { name: 'Draft', hidden: true }),
    move: (slot: HTMLElement | null, options?: Options) => view.rerender(portal(slot, options)),
  };
}

function select(editor: HTMLElement, anchor = 10, focus = 4) {
  const text = editor.firstChild!;
  editor.focus();
  document.getSelection()!.setBaseAndExtent(text, anchor, text, focus);
}

function expectSelection(editor: HTMLElement, anchor = 10, focus = 4) {
  const selection = document.getSelection()!;
  expect(document.activeElement).toBe(editor);
  expect(selection.anchorNode).toBe(editor.firstChild);
  expect(selection.focusNode).toBe(editor.firstChild);
  expect([selection.anchorOffset, selection.focusOffset]).toEqual([anchor, focus]);
}

it('mounts into a connected slot and preserves element identity, selection and caret across desktop moves', () => {
  const { first, second } = setup();
  const { editor, move } = mount(first);
  const host = editor.parentElement!;
  expect(document.activeElement).toBe(editor);
  expect(host.parentElement).toBe(first);

  select(editor);
  move(second);
  expect(host.parentElement).toBe(second);
  expect(screen.getByRole('textbox')).toBe(editor);
  expectSelection(editor);

  select(editor, 6, 6);
  move(null);
  expect(editor.parentElement).toBe(host);
  expect(editor.isConnected).toBe(false);
  move(first);
  expect(host.parentElement).toBe(first);
  expect(screen.getByRole('textbox')).toBe(editor);
  expectSelection(editor, 6, 6);
});

it('discards a pending move when preserveFocus is false and leaves focus with the companion', () => {
  const { first, second, companion } = setup();
  const { editor, move } = mount(first);
  select(editor);
  move(null);
  companion.focus();

  move(second, { preserveFocus: false });
  expect(second.contains(editor)).toBe(true);
  expect(document.activeElement).toBe(companion);
  move(second);
  expect(document.activeElement).toBe(companion);
});

it('waits for a native dialog to open on entry and to close on exit', async () => {
  const { first, target } = setup();
  const dialog = target.closest('dialog')!;
  const { editor, move } = mount(first);
  select(editor);

  move(target);
  expect(target.contains(editor)).toBe(true);
  expect(dialog.open).toBe(false);
  expect(document.activeElement).not.toBe(editor);
  dialog.show();
  await expect.poll(() => document.activeElement).toBe(editor);
  expectSelection(editor);

  select(editor, 7, 7);
  move(first);
  expect(first.contains(editor)).toBe(true);
  expect(dialog.open).toBe(true);
  expect(document.activeElement).not.toBe(editor);
  dialog.close();
  await expect.poll(() => document.activeElement).toBe(editor);
  expectSelection(editor, 7, 7);
});

it('waits for both native dialogs when moving directly between them', async () => {
  const { source, target } = setup();
  const from = source.closest('dialog')!;
  const to = target.closest('dialog')!;
  from.show();
  const { editor, move } = mount(source);
  select(editor);

  move(target);
  to.show();
  const targetControl = screen.getByRole('button', { name: 'Target control' });
  await Promise.resolve(); // Deliver the destination's open mutation.
  expect(document.activeElement).toBe(targetControl);
  from.close();
  await expect.poll(() => document.activeElement).toBe(editor);
  expectSelection(editor);
});

it('waits until the destination is available to receive focus', async () => {
  const { first, second } = setup();
  const { editor, move } = mount(first);
  select(editor);
  second.inert = true;
  second.setAttribute('aria-hidden', 'true');

  move(second);
  expect(second.contains(editor)).toBe(true);
  expect(document.activeElement).not.toBe(editor);
  second.inert = false;
  await Promise.resolve();
  expect(document.activeElement).not.toBe(editor);
  second.removeAttribute('aria-hidden');
  await expect.poll(() => document.activeElement).toBe(editor);
  expectSelection(editor);
});

it('clears the pending snapshot on logical close while mounted children survive', () => {
  const { first, second, companion } = setup();
  const { editor, move } = mount(first);
  select(editor);
  move(null);
  move(null, { active: false, mounted: true });
  companion.focus();

  move(second);
  expect(second.contains(editor)).toBe(true);
  expect(document.activeElement).toBe(companion);

  select(editor, 8, 8);
  move(first);
  expect(first.contains(editor)).toBe(true);
  expectSelection(editor, 8, 8);
});
