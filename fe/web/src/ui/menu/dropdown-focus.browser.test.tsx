import '../../styles/entry.css';
import { DropdownMenu, DropdownMenuItem, DropdownMenuSubMenu } from './public.tsx';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { useState } from '../state/public.ts';

beforeEach(async () => { await page.viewport(1400, 900); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function menu() {
  return render(<DropdownMenu button={{ label: 'Actions' }}>
    <DropdownMenuItem label="First" />
    <DropdownMenuSubMenu label="More">
      <DropdownMenuItem label="Nested action" />
    </DropdownMenuSubMenu>
  </DropdownMenu>);
}

it.each(['pointer', 'keyboard'])('keeps the ordinary %s opening focus target', async modality => {
  menu();
  const trigger = page.getByRole('button', { name: 'Actions' });
  if (modality === 'pointer') await trigger.click();
  else {
    (trigger.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowDown}');
  }
  await expect.element(modality === 'pointer'
    ? page.getByRole('menu', { name: 'Actions' })
    : page.getByRole('menuitem', { name: 'First' })).toHaveFocus();
});

it.each(['pointer', 'keyboard'])('navigates a %s-open menu and restores focus one level at a time', async modality => {
  menu();
  const trigger = page.getByRole('button', { name: 'Actions' });
  if (modality === 'pointer') {
    await trigger.click();
    await expect.element(page.getByRole('menu', { name: 'Actions' })).toHaveFocus();
  } else (trigger.element() as HTMLElement).focus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(page.getByRole('menuitem', { name: 'First' })).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  const more = page.getByRole('menuitem', { name: 'More' });
  await expect.element(more).toHaveFocus();
  await userEvent.keyboard('{ArrowRight}');
  const nested = page.getByRole('menuitem', { name: 'Nested action' });
  await expect.element(nested).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(nested).not.toBeInTheDocument();
  await expect.element(more).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(trigger).toHaveFocus();
});

it('does not let pending keyboard focus override a later pointer open', async () => {
  menu();
  const trigger = page.getByRole('button', { name: 'Actions' });
  (trigger.element() as HTMLElement).focus();
  await userEvent.keyboard('{ArrowDown}{Escape}');
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect.element(page.getByRole('menu', { name: 'Actions' })).toHaveFocus();
});

it('focuses the first item on a controlled reopen after a pointer open', async () => {
  function ControlledMenu() {
    const [open, setOpen] = useState(false);
    return <>
      <DropdownMenu button={{ label: 'Actions' }} isMenuOpen={open} onOpenChange={setOpen}>
        <DropdownMenuItem label="First" />
      </DropdownMenu>
      <button onClick={() => setOpen(false)}>Close programmatically</button>
      <button onClick={() => setOpen(true)}>Reopen programmatically</button>
    </>;
  }
  render(<ControlledMenu />);
  const trigger = page.getByRole('button', { name: 'Actions' });
  await trigger.click();
  await expect.element(page.getByRole('menu')).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Close programmatically' }));
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Reopen programmatically' }));
  await expect.element(page.getByRole('menuitem', { name: 'First' })).toHaveFocus();
});

it('leaves a newer focus owner alone after the menu unmounts before its opening frame', async () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const outside = document.createElement('button');
  outside.textContent = 'Outside';
  document.body.append(outside);
  try {
    const view = menu();
    const trigger = screen.getByRole('button', { name: 'Actions' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    view.unmount();
    outside.focus();

    await act(async () => { await Promise.resolve(); vi.advanceTimersToNextFrame(); });

    expect(document.activeElement).toBe(outside);
  } finally { outside.remove(); }
});

it('keeps exit paint inert while returning focus to the trigger', async () => {
  menu();
  const trigger = page.getByRole('button', { name: 'Actions' });
  (trigger.element() as HTMLElement).focus();
  await userEvent.keyboard('{ArrowDown}');
  const item = page.getByRole('menuitem', { name: 'First' });
  await expect.element(item).toHaveFocus();
  const popup = page.getByRole('menu', { name: 'Actions' }).element();
  await expect.poll(() => popup.getAnimations().length).toBe(0);

  fireEvent.keyDown(item.element(), { key: 'Escape' });
  const [exit] = popup.getAnimations();
  expect(exit).toBeDefined();
  exit.pause();
  try {
    expect(popup.isConnected).toBe(true);
    expect(popup.closest('[inert]')).not.toBeNull();
    expect(item.query()).toBeNull();
    await expect.element(trigger).toHaveFocus();
  } finally {
    exit.finish();
  }
  await expect.poll(() => popup.isConnected).toBe(false);
});
