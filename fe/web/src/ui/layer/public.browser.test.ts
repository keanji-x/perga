import { expect, it } from 'vitest';
import { modalIsOpen, openModalDialogs } from './public.tsx';

it('detects a native dialog while it is modal', () => {
  const dialog = document.createElement('dialog');
  dialog.textContent = 'Preview';
  document.body.append(dialog);
  try {
    dialog.show();
    expect(openModalDialogs()).toEqual([]);
    expect(modalIsOpen()).toBe(false);
    dialog.close();

    dialog.showModal();
    expect(openModalDialogs()).toEqual([dialog]);
    expect(modalIsOpen()).toBe(true);
    dialog.close();

    expect(openModalDialogs()).toEqual([]);
    expect(modalIsOpen()).toBe(false);
  } finally {
    dialog.remove();
  }
});
