/*
 * The Start from picker in a real engine: both layers are `popover` elements, and
 * jsdom has neither the UA close watcher that turns Escape into a light dismiss
 * nor real hover.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';

// These token-free fixtures pin the desktop picker and focus contracts.
// The production-style compact overflow is exercised by new-track-model.browser.test.
beforeEach(async () => { await page.viewport(1280, 720); });

import { NewTrackForm } from './public.tsx';

afterEach(() => { cleanup(); document.body.replaceChildren(); });

function renderForm() {
  return render(
    <NewTrackForm
      area={{ id: 'work', name: 'Work' }}
      submitting={false}
      error={null}
      initialCwd={null}
      /* Never exercised here; the prop is required so a call site cannot render a
               picker that silently lists nothing. */
      listDirectory={vi.fn(() => Promise.resolve({ path: '/', parent: null, entries: [] }))}
      onSubmit={vi.fn()}
    />,
  );
}

/* The centered composer adds a focus highlight to its resting shadow. */
describe('the composer surface', () => {
  /* `--shadow-sheet` is supplied because this project loads CSS Modules
   * without the production stylesheet. */
  beforeEach(() => {
    document.documentElement.style.setProperty('--shadow-sheet', '0px 2px 8px rgba(0, 0, 0, 0.08)');
    document.documentElement.style.setProperty('--rule-hairline', '1px');
    document.documentElement.style.setProperty('--accent-soft', 'rgba(0, 30, 70, 0.15)');
  });
  afterEach(() => {
    document.documentElement.style.removeProperty('--shadow-sheet');
    document.documentElement.style.removeProperty('--rule-hairline');
    document.documentElement.style.removeProperty('--accent-soft');
  });

  function composerBody(): HTMLElement {
    const editable = screen.getByLabelText('What this track should do');
    const body = editable.closest('[data-nc-composer-surface]');
    if (!(body instanceof HTMLElement)) throw new Error('composer body not found');
    return body;
  }

  it('keeps its air shadow and adds a subtle highlight on keyboard focus', async () => {
    renderForm();
    const field = screen.getByLabelText('What this track should do');
    /* The page focuses the field on arrival. */
    await waitFor(() => { expect(document.activeElement).toBe(field); });
    field.blur();
    await waitFor(() => { expect(document.activeElement).not.toBe(field); });
    const restingShadow = getComputedStyle(composerBody()).boxShadow;
    expect(restingShadow).toBe('rgba(0, 0, 0, 0.08) 0px 2px 8px 0px');
    expect(restingShadow).not.toContain('0px 0px 0px 2px');
    expect(getComputedStyle(composerBody()).borderWidth).toBe('0px');
    expect(getComputedStyle(composerBody()).outlineStyle).toBe('none');
    field.focus();
    expect(getComputedStyle(composerBody()).boxShadow).not.toBe(restingShadow);
    expect(getComputedStyle(composerBody()).borderWidth).toBe('0px');
    expect(getComputedStyle(composerBody()).outlineStyle).toBe('none');
    field.blur();
    expect(getComputedStyle(composerBody()).boxShadow).toBe(restingShadow);
  });

  it('does not ring the whole composer when a chip takes focus', async () => {
    renderForm();
    trigger().focus();
    await waitFor(() => { expect(document.activeElement).toBe(trigger()); });
    expect(getComputedStyle(composerBody()).boxShadow).not.toContain('0px 0px 0px 2px');
  });
});

function trigger(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Default folder' });
}
