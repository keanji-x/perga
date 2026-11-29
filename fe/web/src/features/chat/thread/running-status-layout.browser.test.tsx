import '../../../styles/entry.css';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import type { ConversationActivity, ConversationTurn, ConversationTurnOutcome } from '../../../../../core/domain/conversation.ts';
import { ChatThread } from './public.tsx';
const RUNNING_TURN = Object.freeze({ id: 't1', sessionId: 'chat', turnIndex: 1, epoch: 1, triggerKind: 'user', status: 'running', startedAtMs: null });

beforeEach(async () => { await commands.emulateReducedMotion(true); });
afterEach(async () => {
  cleanup(); document.documentElement.style.removeProperty('font-size');
  await commands.emulateReducedMotion(false);
});

function thought(id: string): ConversationActivity {
  return { id, author: 'activity', tool: null, verb: 'Thought', target: null, state: 'done', durationMs: null, detail: 'Reasoning', atMs: 1 };
}
const conversation = Object.freeze({ id: 'chat', trackId: 'track', provider: 'codex' as const, kind: 'codex' as const, title: null, state: 'running' as const, updatedAt: 1 });

function inspectWorkingStatus(container: HTMLElement) {
  const meta = screen.getByRole('status', { name: 'Current response status' });
  const marker = container.querySelector<SVGSVGElement>('svg[data-nc-activity="working"]')!;
  expect(marker).not.toBeNull();
  expect(marker.closest('[data-nc-current-meta]')).toBe(meta);
  const label = within(meta).getByText('Working…', { exact: true });
  expect(getComputedStyle(label).clip).toBe('rect(0px, 0px, 0px, 0px)');
  return marker;
}

it('keeps the unnamed tool announcement out of the visible running row', () => {
  const { container } = render(<ChatThread hasPendingMessages={false} canContinue={false} cards={{}} stalled={false}
    conversation={conversation} turns={[]} runtimeStatus={{ kind: 'running', phase: 'tool' }} />);
  const meta = screen.getByRole('status', { name: 'Current response status' });
  expect(container.querySelector('svg[data-nc-activity="working"]')?.closest('[data-nc-current-meta]')).toBe(meta);
  expect(getComputedStyle(within(meta).getByText('Tool running')).clip).toBe('rect(0px, 0px, 0px, 0px)');
  expect(within(meta).queryByText('Tool: running')).toBeNull();
});

it.each([[192, 16, false], [192, 16, true], [320, 16, false], [320, 16, true], [232, 32, false], [232, 32, true]] as const)('keeps completed Thought separate from one inline Running indicator (%ipx, %ipx text, grouped: %s)', (width, font, grouped) => {
  document.documentElement.style.fontSize = `${font}px`;
  const { container } = render(<div style={{ width }}><ChatThread hasPendingMessages={false} canContinue={false} cards={{}} stalled={false}
    conversation={conversation} turns={grouped ? [thought('one'), thought('two')] : [thought('one')]} lastSessionTurn={RUNNING_TURN} /></div>);
  const entry = container.querySelector<HTMLElement>('[data-nc-entry]')!;
  const header = within(entry).getByRole('button', { name: /Thought/ });
  expect(header.querySelector('svg')!.checkVisibility()).toBe(true);
  const marker = inspectWorkingStatus(container);
  const complete = header.querySelector('svg')!.getBoundingClientRect();
  const active = marker.getBoundingClientRect();
  expect(Math.abs(complete.left + complete.width / 2 - active.left - active.width / 2)).toBeLessThanOrEqual(1);
  expect(container.querySelectorAll('[data-nc-activity="working"]')).toHaveLength(1);
});

it('hands the live mark between the status row and an executing tool without duplication', () => {
  const done = [thought('one'), thought('two')];
  const props = { hasPendingMessages: false, canContinue: false, cards: {}, stalled: false, conversation };
  const { container, rerender } = render(<ChatThread {...props} turns={done} lastSessionTurn={RUNNING_TURN} />);
  inspectWorkingStatus(container);
  const meta = within(screen.getByRole('status', { name: 'Current response status' }));
  expect(meta.queryByRole('separator')).toBeNull();
  const actions = meta.getByRole('group', { name: 'Response actions' });
  expect(getComputedStyle(actions).opacity).toBe('0');
  expect(within(actions).getByRole('button', { name: 'Copy reply (unavailable)' })).toBeTruthy();
  expect(within(actions).getByRole('button', { name: 'Regenerate (unavailable)' })).toBeTruthy();
  const running: ConversationActivity = { ...thought('tool'), verb: 'Calling tool', state: 'running' };
  rerender(<ChatThread {...props} turns={[...done, running]} lastSessionTurn={RUNNING_TURN} />);
  expect(container.querySelector('[data-nc-current-meta] [data-nc-activity="working"]')).toBeNull();
  expect([...container.querySelectorAll('[data-nc-live] [role="progressbar"]')].filter(node => node.checkVisibility({ visibilityProperty: true }))).toHaveLength(1);
  rerender(<ChatThread {...props} turns={[...done, { ...running, state: 'done' }]} lastSessionTurn={RUNNING_TURN} />);
  inspectWorkingStatus(container);
  rerender(<ChatThread {...props} turns={[...done, { ...running, state: 'done' }]} />);
  expect(container.querySelector('[data-nc-activity="working"]')).toBeNull();
});


it.each([[192, 16], [320, 16], [232, 32]] as const)('keeps a single streaming arc for paragraphs, code and tables (%ipx, %ipx text)', (width, font) => {
  document.documentElement.style.fontSize = `${font}px`;
  const props = { hasPendingMessages: false, canContinue: false, cards: {}, stalled: false, conversation };
  const reply: ConversationTurn = { id: 'reply', author: 'agent', text: 'First words', atMs: 2 };
  const { container, rerender } = render(<div style={{ width }}><ChatThread {...props} turns={[reply]} lastSessionTurn={RUNNING_TURN} /></div>);
  for (const text of ['First words', 'Explanation.\n\n```ts\nconst answer = 42;\n```', '| A | B |\n|---|---|\n| one | two |']) {
    rerender(<div style={{ width }}><ChatThread {...props} turns={[{ ...reply, text }]} lastSessionTurn={RUNNING_TURN} /></div>);
    inspectWorkingStatus(container);
    expect(container.querySelector('[data-nc-turn="agent"] [data-nc-activity]')).toBeNull();
    expect(container.querySelectorAll('[data-nc-activity="working"]')).toHaveLength(1);
  }
  rerender(<div style={{ width }}><ChatThread {...props} turns={[reply]} /></div>);
  expect(container.querySelector('[data-nc-activity="working"]')).toBeNull();
});

it.each([false, true])('shows a static, truthful status for unfinished calls after interruption (grouped: %s)', (grouped) => {
  const running: ConversationActivity = { ...thought('tool'), verb: 'Calling tool', state: 'running', target: 'Read file' };
  const interrupted: ConversationTurnOutcome = { id: 'end', author: 'turn', status: 'interrupted', turnId: 't1', elapsedMs: null, atMs: 3 };
  const props = { hasPendingMessages: false, canContinue: false, cards: {}, stalled: false, conversation };
  const calls = grouped ? [thought('done'), running] : [running];
  const { container, rerender } = render(<ChatThread {...props} turns={calls} lastSessionTurn={RUNNING_TURN} />);
  rerender(<ChatThread {...props} lastSessionTurn={{ ...RUNNING_TURN, status: 'interrupted' }} turns={[...calls, interrupted]} />);
  const entry = container.querySelector<HTMLElement>('[data-nc-entry]')!;
  expect(entry.textContent).toContain('Completion unconfirmed');
  const icon = [...entry.querySelectorAll('svg')].find(node => node.checkVisibility() && node.closest('[data-nc-unconfirmed]'));
  expect(icon).toBeDefined();
  for (const label of within(entry).queryAllByText('Running', { exact: true })) expect(label.checkVisibility()).toBe(false);
  expect(container.querySelector('[data-nc-live] [role="progressbar"]')).toBeNull();
  const meta = within(screen.getByRole('status', { name: 'Current response status' }));
  expect(meta.getByText('Stopped')).toBeTruthy();
  expect(meta.getByRole('separator')).toBeTruthy();
});
