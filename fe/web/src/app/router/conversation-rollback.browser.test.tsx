import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { renderSessionFixture } from './conversation-session-fixture.tsx';
import { sessionItem, sessionPage, sessionReply, sessionTurn } from './conversation-session-data.ts';

afterEach(cleanup);

async function openConversation(supportsRollback = true, hasForkAnchor = true) {
  await page.viewport(1280, 844);
  const id = 'daily-planner';
  const items = [
    sessionItem(id, 1, 'First prompt', 'user'), sessionItem(id, 2, 'First reply'),
    sessionItem(id, 3, 'Second prompt', 'user', 'turn-2'), sessionItem(id, 4, 'Second reply', 'assistant_text', 'turn-2'),
  ];
  const turns = [
    { ...sessionTurn(id, 'turn-1', 'completed'), hasForkAnchor },
    { ...sessionTurn(id, 'turn-2', 'completed'), turnIndex: 2, hasForkAnchor: true },
  ];
  const controls: unknown[] = [];
  const view = renderSessionFixture({ initial: '/track/daily?panel=conversations', reply: request => {
    const session = view.sessions[0];
    if (request.path === '/api/v1/sessions/daily-planner/control') {
      controls.push(request.body);
      const reason = (request.body as { action: string }).action;
      session.epoch += 1;
      for (const turn of turns) {
        if (reason === 'reset_context' || turn.turnIndex > 1) turn.supersededByEpoch ??= session.epoch;
      }
      items.push({ id: items.length + 1, sessionId: id, turnId: null, kind: 'epoch_boundary',
        payload: { epoch: session.epoch, reason }, createdAtMs: 5 });
      return sessionReply(session);
    }
    if (!request.path.startsWith('/api/v1/sessions/daily-planner/items?')) return undefined;
    const data = sessionPage(session, items);
    return sessionReply({ ...data, capabilities: { ...data.capabilities, supportsRollback }, turns, lastTurn: turns[1] });
  } });
  await page.getByRole('button', { name: /Conversation Daily Planner conversation/ }).click();
  await expect.element(page.getByText('Second reply', { exact: true })).toBeVisible();
  const field = page.getByRole('combobox', { name: 'Message' });
  await expect.element(field).toHaveAttribute('contenteditable', 'true');
  return { controls, field, undo: page.getByRole('button', { name: 'Undo & edit', exact: true }) };
}

it('hides all Undo actions without support', async () => {
  const { undo } = await openConversation(false);
  await expect.element(undo).not.toBeInTheDocument();
});

it('hides Undo on the second prompt when the preceding anchor is missing', async () => {
  const { undo } = await openConversation(true, false);
  await expect.element(undo).toBeVisible();
  expect(undo.element().closest('[data-nc-entry]')?.textContent).toContain('First prompt');
  expect(undo.all()).toHaveLength(1);
});

it('forks through the previous turn, folds the undone exchange and refills the composer', async () => {
  const { controls, field, undo } = await openConversation();
  await expect.poll(() => undo.all().length).toBe(2);
  await undo.last().click();
  const dialog = page.getByRole('dialog', { name: 'Undo this message?' });
  await expect.element(dialog).toHaveTextContent('Rolls back conversation context before this message. Workspace files and external side effects are not reverted.');
  expect(controls).toEqual([]);
  await dialog.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.element(page.getByText('Context rolled back · Epoch 2')).toBeVisible();
  expect(controls).toEqual([{ action: 'rollback', turnId: 'turn-1', expectedEpoch: 1 }]);
  await expect.element(field).toHaveTextContent('Second prompt');
  await expect.element(field).toHaveFocus();
  await expect.element(page.getByText('Second reply', { exact: true })).not.toBeInTheDocument();
  const fold = page.getByRole('button', { name: 'Rolled back · Turn 2' });
  await expect.element(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  await expect.element(page.getByText('Second reply', { exact: true })).toBeVisible();
  expect(undo.all()).toHaveLength(1);
});

it.each([true, false])('resets before the first turn with an explicit draft choice (replace=%s)', async replace => {
  const { controls, field, undo } = await openConversation();
  await field.fill('Unsent draft');
  await undo.first().click();
  await expect.element(page.getByText(/You have an unsent draft/)).toBeVisible();
  await page.getByRole('button', { name: replace ? 'Undo & replace draft' : 'Undo & keep draft' }).click();
  await expect.element(page.getByText('Context reset · Epoch 2')).toBeVisible();
  expect(controls).toEqual([{ action: 'reset_context', expectedEpoch: 1 }]);
  await expect.element(field).toHaveTextContent(replace ? 'First prompt' : 'Unsent draft');
  await expect.element(field).toHaveFocus();
  await expect.element(undo).not.toBeInTheDocument();
});
