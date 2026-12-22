// @vitest-environment jsdom
// `Conversation.state` is the server's session reading and reads into none of the fold: the harness
// leaves it at `turn_pending` / `running` long after a turn ended.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../../../../core/domain/conversation.ts';
import { ChatList, type ChatListProps } from './public.tsx';

afterEach(cleanup);

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return { provider: 'codex' as const,
    id: 'c1', trackId: 'w1', title: 'Assistant', kind: 'agent', isLead: false,
    state: 'turn_pending', updatedAt: 1, lastTurnCompletedAt: null, ...overrides,
  };
}

function draw(props: Partial<ChatListProps> & Pick<ChatListProps, 'cards'>) {
  render(<ChatList conversations={[conversation()]} showTrack={false} onOpen={vi.fn()} {...props} />);
  const row = screen.getByRole('button', { name: /^Conversation Assistant/ });
  const indicator = row.closest('li')?.querySelector('[data-nc-activity]')?.getAttribute('data-nc-activity');
  const describedBy = row.getAttribute('aria-describedby');
  return {
    row,
    indicator,
    label: row.getAttribute('aria-label'),
    description: describedBy === null ? null : document.getElementById(describedBy)?.textContent ?? null,
  };
}

describe('conversation rows read activity.cards, not session state', () => {
  it('shows nothing for a turn_pending row the kernel lists no verdict for', () => {
    const { indicator, label, description } = draw({ cards: {} });
    expect(indicator).toBeUndefined();
    expect(label).toBe('Conversation Assistant');
    expect(description).toBeNull();
  });

  it('spins, and says so in the name only, for a card the kernel calls working', () => {
    const { indicator, label, description } = draw({ cards: { c1: 'working' } });
    expect(indicator).toBe('working');
    expect(label).toBe('Conversation Assistant, working');
    expect(description).toBeNull();
  });

  it('describes a failed card as needing attention, not input, and never as live', () => {
    const { indicator, label, description } = draw({ cards: { c1: 'failed' } });
    expect(indicator).toBe('failed');
    expect(label).toBe('Conversation Assistant');
    expect(label).not.toMatch(/, (live|working)$/);
    expect(description).toBe('Needs repair');
  });

  it('describes a card waiting for input as needing input', () => {
    const { indicator, description } = draw({ cards: { c1: 'input' } });
    expect(indicator).toBe('attention');
    expect(description).toBe('Needs input');
  });

  it('reads another card’s verdict as nothing about this row', () => {
    const { indicator } = draw({ cards: { other: 'working' } });
    expect(indicator).toBeUndefined();
  });

  it('shows unread from the receipt set, below every kernel verdict', () => {
    const unread = draw({ cards: {}, unreadIds: new Set(['c1']) });
    expect(unread.indicator).toBe('unread');
    expect(unread.description).toBe('Unread updates');
    cleanup();
    const working = draw({ cards: { c1: 'working' }, unreadIds: new Set(['c1']) });
    expect(working.indicator).toBe('working');
  });

  it('keeps a blocked row red whether it is open or closed', () => {
    for (const activeId of ['c1', 'c2', null]) {
      const blocked = draw({ cards: { c1: 'failed' }, activeId, awaitingInputIds: new Set(['c1']) });
      expect(blocked.indicator).toBe('failed');
      expect(blocked.description).toBe('Needs repair');
      cleanup();
    }
  });
});


it('distinguishes Primary and Assistant by their declared role even when their names are swapped', () => {
  const onOpen = vi.fn();
  const planner = conversation({ id: 'planner', title: 'Assistant', kind: 'agent', isLead: true });
  const assistant = conversation({ id: 'assistant', title: 'Planner', kind: 'agent' });
  render(<ChatList context cards={{}} showTrack={false} conversations={[planner, assistant]} onOpen={onOpen} />);
  const plannerRow = screen.getByRole('button', { name: 'Conversation Assistant' });
  const assistantRow = screen.getByRole('button', { name: 'Conversation Planner' });
  const description = (row: HTMLElement) => document.getElementById(row.getAttribute('aria-describedby') ?? '')?.textContent;
  expect(description(plannerRow)).toBe('Primary');
  expect(plannerRow.title).toBe('Primary: Assistant');
  expect(assistantRow.title).toBe('Assistant: Planner');
  expect(description(assistantRow)).toBe('Assistant');
  expect(plannerRow.textContent).toContain('Primary');
  expect(plannerRow.querySelector('svg')?.classList.contains('lucide-compass')).toBe(true);
  expect(assistantRow.querySelector('svg')?.classList.contains('lucide-message-square')).toBe(true);
  plannerRow.click(); assistantRow.click();
  expect(onOpen.mock.calls).toEqual([[planner], [assistant]]);
});


it.each([false, true])('archives through either renderer and preserves failed rows (context=%s)', async context => {
  const onArchive = vi.fn().mockRejectedValue(new Error('Archive refused'));
  render(<ChatList context={context} cards={{}} onOpen={vi.fn()} onArchive={onArchive} conversations={[
    conversation(), conversation({ id: 'planner', kind: 'agent', isLead: true, title: 'Planner' }),
  ]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Actions for conversation: Planner' }));
  expect(await screen.findByRole('menuitem', { name: 'Copy' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Archive conversation' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'Rename conversation' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Actions for conversation: Assistant' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive conversation' }));
  await waitFor(() => expect(onArchive).toHaveBeenCalledWith('c1', true));
  expect((await screen.findByRole('alert')).textContent).toBe('Archive refused');
  expect(screen.getByRole('button', { name: 'Conversation Assistant' })).not.toBeNull();
});

it.each([false, true])('keeps archived history accessible and restores the original id (context=%s)', async context => {
  const onArchive = vi.fn().mockResolvedValue(undefined);
  const onOpen = vi.fn();
  const row = conversation({ archivedAt: 5 });
  render(<ChatList context={context} cards={{}} onOpen={onOpen} onArchive={onArchive} conversations={[row]} />);
  expect(screen.queryByRole('button', { name: 'Conversation Assistant' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Archived conversations' }));
  fireEvent.click(screen.getByRole('button', { name: 'Conversation Assistant' }));
  expect(onOpen).toHaveBeenCalledWith(row);
  fireEvent.click(screen.getByRole('button', { name: 'Actions for conversation: Assistant' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Restore conversation' }));
  await waitFor(() => expect(onArchive).toHaveBeenCalledWith('c1', false));
});

it.each([false, true])('keeps archive and restore available on a parent assistant (archived=%s)', async archived => {
  const parent = conversation({ id: 'parent', title: 'Review', archivedAt: archived ? 5 : null });
  const child = conversation({ id: 'child', parentSessionId: parent.id, archivedAt: parent.archivedAt });
  const onArchive = vi.fn().mockResolvedValue(undefined);
  render(<ChatList context cards={{}} onOpen={vi.fn()} onArchive={onArchive} conversations={[parent, child]} />);
  if (archived) fireEvent.click(screen.getByRole('button', { name: 'Archived conversations' }));

  expect(screen.getByRole('button', { name: 'Child conversations for Review' }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'Actions for conversation: Review' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: archived ? 'Restore conversation' : 'Archive conversation' }));
  expect(onArchive).toHaveBeenCalledExactlyOnceWith(parent.id, !archived);
});

it.each([undefined, 'former-parent'])('pins Primary above a newer root (parent: %s)', parentSessionId => {
  const primary = conversation({ id: 'primary', title: 'Lead', trackTitle: 'Release planning', isLead: true, parentSessionId });
  const other = conversation({ id: 'former-parent', title: 'Recent discussion', updatedAt: 3 });
  const child = conversation({ id: 'child', title: 'Worker', parentSessionId: primary.id });
  render(<ChatList context cards={{}} onOpen={vi.fn()} conversations={[other, child, primary]} />);

  expect(screen.getAllByRole('button', { name: /^Conversation / }).map(row => row.getAttribute('aria-label')))
    .toEqual(['Conversation Release planning', 'Conversation Recent discussion']);
  fireEvent.click(screen.getByRole('button', { name: 'Child conversations for Release planning' }));
  expect(screen.getByRole('button', { name: 'Conversation Worker' })).toBeTruthy();
});

it('rolls up direct child activity and reopens a manually closed branch on new attention', () => {
  const parent = conversation({ id: 'parent', title: 'Lead', trackTitle: 'Release planning', isLead: true });
  const child = conversation({ id: 'kid', title: 'Review changes', parentSessionId: parent.id });
  const grandchild = conversation({ id: 'grandkid', title: 'Check notes', parentSessionId: child.id });
  const sibling = conversation({ id: 'sibling', title: 'Check tests', parentSessionId: parent.id });
  const onOpen = vi.fn();
  const draw = (activity: ChatListProps['cards']) => <ChatList context cards={activity} onOpen={onOpen}
    conversations={[parent, child, grandchild, sibling]} />;
  const { rerender } = render(draw({ kid: 'working' }));
  const disclosure = screen.getByRole('button', { name: 'Child conversations for Release planning' });
  const indicator = () => screen.getByRole('button', { name: /^Conversation Release planning/ }).querySelector('[data-nc-activity]');
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  expect(indicator()).toBeNull();
  expect(screen.getByRole('button', { name: 'Conversation Review changes, working' })).toBeTruthy();
  fireEvent.click(disclosure);
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('Child active')).toBeTruthy();
  expect(disclosure.getAttribute('title')).toBe('Active in child: Review changes');
  expect(indicator()?.getAttribute('data-nc-activity')).toBe('working');
  expect(screen.queryByRole('button', { name: 'Conversation Review changes, working' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Conversation Check notes' })).toBeTruthy();

  rerender(draw({ kid: 'failed', sibling: 'input', parent: 'input' }));
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  expect(indicator()?.getAttribute('data-nc-activity')).toBe('attention');
  fireEvent.click(screen.getByRole('button', { name: 'Conversation Review changes' }));
  expect(onOpen).toHaveBeenCalledWith(child);

  fireEvent.click(disclosure);
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  expect(indicator()?.getAttribute('data-nc-activity')).toBe('failed');
  rerender(draw({ sibling: 'input' }));
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  rerender(draw({ sibling: 'failed' }));
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  rerender(draw({ kid: 'failed', sibling: 'failed' }));
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');

  rerender(draw({ parent: 'input', kid: 'working' }));
  fireEvent.click(disclosure);
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('Child active')).toBeNull();
  expect(screen.getByText('Primary · 2')).toBeTruthy();
  expect(indicator()?.getAttribute('data-nc-activity')).toBe('attention');
});
