import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionInput, sessionItem, sessionPage, sessionReply, sessionTurn } from './conversation-session-data.ts';

afterEach(cleanup);

async function openConversation(supportsRollback = true, hasForkAnchor = true, splitBatch = false, nativeThreadId: string | null = 'thr_codex_1') {
  await page.viewport(1280, 844);
  const id = 'daily-planner';
  const items = [
    sessionItem(id, 1, 'First prompt', 'user'), sessionItem(id, 2, 'First reply'),
    sessionItem(id, 3, 'Second prompt', 'user', 'turn-2'), sessionItem(id, 4, 'Batched follow-up', 'user', 'turn-2'),
    { ...sessionItem(id, 5, '', 'user', 'turn-2'), payload: { content: 'Delivered steer', inputId: 'extra', steered: true, sequence: 2 }, messageStatus: 'completed' as const },
    sessionItem(id, 6, 'Second reply', 'assistant_text', 'turn-2'),
  ];
  const turns = [
    { ...sessionTurn(id, 'turn-1', 'completed'), userItemId: 1, hasForkAnchor },
    { ...sessionTurn(id, 'turn-2', 'completed'), turnIndex: 2, userItemId: 3, hasForkAnchor: true },
  ];
  const controls: unknown[] = [];
  const messages: unknown[] = [];
  let control: Promise<boolean> | undefined;
  const deferControl = () => {
    let finish!: (success: boolean) => void;
    control = new Promise<boolean>(resolve => { finish = resolve; });
    return finish;
  };
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: async request => {
    const session = view.sessions[0];
    session.nativeThreadId = nativeThreadId;
    if (request.path === '/api/v1/sessions/daily-planner/control') {
      controls.push(request.body);
      if (control && !await control) return {
        status: 409, statusText: 'Conflict', body: { code: 'conflict', error: 'Undo refused' },
      };
      const { action, turnId } = request.body as { action: string; turnId: string };
      const through = action === 'reset_context' ? turns.find(t => t.id === turnId)!.turnIndex - 1 : 1;
      session.epoch += 1;
      for (const turn of turns) {
        if (turn.turnIndex > through) {
          turn.supersededByEpoch ??= session.epoch;
          turn.hasForkAnchor = false;
        }
      }
      return sessionReply(session);
    }
    if (request.method === 'POST' && request.path === '/api/v1/sessions/daily-planner/messages') {
      messages.push(request.body);
      items.push(sessionItem(id, 7, (request.body as { content: string }).content, 'user', 'turn-3'));
      return sessionReply({ ...sessionInput(id, 'input-7'), turnId: 'turn-3' });
    }
    if (!request.path.startsWith('/api/v1/sessions/daily-planner/items?')) return undefined;
    const data = sessionPage(session, splitBatch ? items.slice(3) : items);
    return sessionReply({ ...data, capabilities: { ...data.capabilities, supportsRollback, rollbackFloorTurnIndex: hasForkAnchor ? 0 : 1 }, turns, lastTurn: turns[1] });
  } });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).toBeVisible();
  const field = page.getByRole('combobox', { name: 'Message' });
  await expect.element(field).toHaveAttribute('contenteditable', 'true');
  return { controls, messages, deferControl, field, undo: page.getByRole('button', { name: 'Undo & edit', exact: true }) };
}

it('hides Undo without support', async () => {
  const { undo } = await openConversation(false);
  await expect.element(undo).not.toBeInTheDocument();
});

it('only offers the first-turn reset when no native thread is bound', async () => {
  const { undo } = await openConversation(true, true, false, null);
  await expect.poll(() => undo.all().map(button => button.element().closest('[data-nc-entry]')?.textContent))
    .toEqual([expect.stringContaining('First prompt')]);
});

it('keeps unanchored history visible when undoing the first anchored turn', async () => {
  const { undo, controls } = await openConversation(true, false);
  await expect.poll(() => undo.all().length).toBe(1);
  await undo.click();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Rolled back · Turn|Context rolled back/)).not.toBeInTheDocument();
  await expect.element(page.getByText('First reply', { exact: true })).toBeVisible();
  expect(controls).toEqual([{ action: 'reset_context', turnId: 'turn-2', expectedEpoch: 1 }]);
});

it.each([true, false])('excludes batched follow-ups and steers even across pages (split=%s)', async split => {
  const { undo } = await openConversation(true, true, split);
  await expect.element(page.getByText('Batched follow-up', { exact: true })).toBeVisible();
  await expect.element(page.getByText('Delivered steer', { exact: true })).toBeVisible();
  await expect.poll(() => undo.all().map(button => button.element().closest('[data-nc-entry]')?.textContent))
    .toEqual(split ? [] : [expect.stringContaining('First prompt'), expect.stringContaining('Second prompt')]);
});

it('reveals Undo at the lower left of the bubble without adding a line', async () => {
  const { field, undo } = await openConversation();
  await expect.poll(() => undo.all().length).toBe(2);
  const prompt = page.getByText('Second prompt', { exact: true });
  const bubble = prompt.element();
  const button = undo.last().element() as HTMLButtonElement;
  const actions = bubble.previousElementSibling!;
  expect(actions.contains(button)).toBe(true);
  const bounds = bubble.getBoundingClientRect();
  expect(button.getBoundingClientRect().right).toBeLessThan(bounds.left);
  expect(button.getBoundingClientRect().bottom).toBeCloseTo(bounds.bottom, 0);
  expect(bubble.parentElement!.getBoundingClientRect().height).toBeCloseTo(bounds.height, 0);
  await field.hover();
  await expect.poll(() => getComputedStyle(actions).opacity).toBe('0');
  await prompt.hover();
  await expect.poll(() => getComputedStyle(actions).opacity).toBe('1');
  await field.hover();
  await expect.poll(() => getComputedStyle(actions).opacity).toBe('0');
  button.focus();
  await expect.poll(() => getComputedStyle(actions).opacity).toBe('1');
});

it('forks through the previous turn, hides the undone exchange and refills the composer', async () => {
  const { controls, field, undo } = await openConversation();
  await expect.poll(() => undo.all().length).toBe(2);
  await undo.last().click();
  const dialog = page.getByRole('dialog', { name: 'Undo this message?' });
  await expect.element(dialog).toHaveTextContent('Rolls back conversation context before this message. Workspace files and external side effects are not reverted.');
  expect(controls).toEqual([]);
  await dialog.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Rolled back · Turn|Context rolled back/)).not.toBeInTheDocument();
  expect(controls).toEqual([{ action: 'rollback', turnId: 'turn-1', expectedEpoch: 1 }]);
  await expect.element(field).toHaveTextContent('Second prompt');
  await expect.element(field).toHaveFocus();
  await expect.element(page.getByText('Batched follow-up', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('Delivered steer', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText('First reply', { exact: true })).toBeVisible();
  await expect.poll(() => undo.all().length).toBe(1);
});

it.each([true, false])('resets before the first turn with an explicit draft choice (replace=%s)', async replace => {
  const { controls, field, undo } = await openConversation();
  await field.fill('Unsent draft');
  await undo.first().click();
  await expect.element(page.getByText(/You have an unsent draft/)).toBeVisible();
  await page.getByRole('button', { name: replace ? 'Undo & replace draft' : 'Undo & keep draft' }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Rolled back · Turn|Context rolled back/)).not.toBeInTheDocument();
  await expect.element(page.getByText('First reply', { exact: true })).not.toBeInTheDocument();
  expect(controls).toEqual([{ action: 'reset_context', turnId: 'turn-1', expectedEpoch: 1 }]);
  await expect.element(field).toHaveTextContent(replace ? 'First prompt' : 'Unsent draft');
  await expect.element(field).toHaveFocus();
  await expect.element(undo).not.toBeInTheDocument();
});

it.each([true, false])('edits and queues a replacement before Undo acknowledges (first turn=%s)', async first => {
  const { field, undo, messages, deferControl } = await openConversation();
  const finish = deferControl();
  await (first ? undo.first() : undo.last()).click();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
  const kept = page.getByText('First reply', { exact: true });
  if (first) await expect.element(kept).not.toBeInTheDocument();
  else await expect.element(kept).toBeVisible();
  await expect.element(field).toHaveTextContent(first ? 'First prompt' : 'Second prompt');
  await expect.element(field).toHaveFocus();
  await expect.element(undo).not.toBeInTheDocument();
  await field.fill('Edited replacement');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.element(field).toHaveTextContent('');
  const replacement = page.getByRole('paragraph').filter({ hasText: /^Edited replacement$/ });
  await expect.element(replacement).toBeVisible();
  expect(messages).toEqual([]);
  finish(true);
  await expect.poll(() => messages).toEqual([{ content: 'Edited replacement', mode: 'default', expectedEpoch: 2 }]);
  await expect.element(field).toHaveAttribute('contenteditable', 'true');
  await expect.element(replacement).toBeVisible();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
});

it.each([false, true])('restores the exchange and edits after a refused Undo (submitted=%s)', async submitted => {
  const { field, undo, messages, deferControl } = await openConversation();
  const finish = deferControl();
  await undo.last().click();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  const reply = page.getByText('Second reply', { exact: true });
  await expect.element(reply).not.toBeInTheDocument();
  await expect.element(field).toHaveTextContent('Second prompt');
  await field.fill('Keep these edits');
  if (submitted) {
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.element(field).toHaveTextContent('');
  }
  finish(false);
  await expect.element(reply).toBeVisible();
  await expect.element(page.getByText('Undo refused', { exact: true })).toBeVisible();
  await expect.element(field).toHaveTextContent('Keep these edits');
  expect(messages).toEqual([]);
});
