// @vitest-environment jsdom
//
// The desktop painter against `checkProjection`'s synthetic mount: this file checks the painter, not the page.

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { PanelRow, RowModuleView } from '../../../../../core/view/panel.ts';
import { checkProjection, checkProjectionIn } from '../../../../../tools/projection/public.ts';
import { paintModule } from '../../../../../core/view/panel.ts';
import { captureContextProjection } from './test-fixtures.tsx';
import { makeDesktopPainter, type DesktopLeaf } from './desktop-painter.tsx';

/** The one mount every case uses: it renders exactly what the painter painted; a non-module leaf at this level is a thrown error, not a guess. */
const mount = (painted: readonly DesktopLeaf[]): Element =>
  render(<>{painted.map((leaf) => {
    if (leaf.slot !== 'module') throw new Error(`checkProjection handed back a ${leaf.slot} leaf`);
    return leaf.node;
  })}</>).container;

const titled: PanelRow = {
  id: 'card-1',
  title: 'Build log',
  kind: 'terminal',
  badges: [],
  status: null,
  activity: null,
  actions: [
    { kind: 'open-card', cardId: 'card-1', label: null, hint: null, description: null },
    {
      kind: 'delete-card', cardId: 'card-1', label: 'Delete terminal Build log',
      hint: 'Delete terminal', description: null,
    },
  ],
};

/** No title, so the kind took the name slot; kernel-owned, so the view model derives no `delete-card`. */
const untitled: PanelRow = {
  id: 'card-2',
  title: 'harness',
  kind: null,
  badges: [{ id: 'kernel-owned', text: 'kernel-owned', struck: false }],
  status: null,
  activity: null,
  actions: [{ kind: 'open-card', cardId: 'card-2', label: null, hint: null, description: null }],
};

const cardsModule: RowModuleView = {
  key: 'cards', title: 'Terminals', empty: '还没有工具', rows: [titled, untitled],
};
const emptyCards: RowModuleView = { ...cardsModule, rows: [] };

describe('the desktop painter’s capability table', () => {
  it('supports delete-card when the host passed onDeleteCard', () => {
    expect(makeDesktopPainter({ onDeleteCard: vi.fn() }).action['delete-card'])
      .toEqual({ supported: true });
  });

  it('does not support delete-card when the host passed none, and says why', () => {
    const support = makeDesktopPainter({}).action['delete-card'];
    expect(support.supported).toBe(false);
    expect(support.supported === false && support.why).toContain('onDeleteCard');
  });

  it('supports the two navigations unconditionally — the page draws them with or without a callback', () => {
    const painter = makeDesktopPainter({});
    expect(painter.action['open-card']).toEqual({ supported: true });
    expect(painter.action['reveal-block']).toEqual({ supported: true });
  });
});

describe('the desktop painter is a faithful projection of a Cards module', () => {
  it('with a titled deletable row and an untitled kernel-owned one', async () => {
    const painter = makeDesktopPainter({ onDeleteCard: vi.fn() });
    const root = mount([paintModule(painter, cardsModule)]);
    expect(checkProjectionIn(painter, [cardsModule], await captureContextProjection(root))).toEqual([]);
  });

  it('with no delete handler, so every delete-card is filtered away', () => {
    expect(checkProjection(makeDesktopPainter({}), [cardsModule], mount)).toEqual([]);
  });

  it('with zero rows after expanding the Workbench', () => {
    const painter = makeDesktopPainter({ workbenchDisclosure: { open: true, onOpenChange: vi.fn() } });
    expect(checkProjection(painter, [emptyCards], mount)).toEqual([]);
  });
});

it('shows a watch on folded Progress until active Flow execution takes precedence', () => {
  const watch = { id: 'ci', kind: 'task_waiting', state: 'working', label: 'CI', reason: 'Watching',
    target: { kind: 'task', taskId: 'ci' } } as const;
  const run = { ...watch, id: 'run', kind: 'task_running', label: 'Build', reason: 'Running task' } as const;
  const paint = (open: boolean, active: boolean) => mount([paintModule(makeDesktopPainter({
    extraProgressSources: active ? [watch, run] : [watch], onRevealActivitySource: vi.fn(),
    progressDisclosure: { open, onOpenChange: vi.fn() },
  }), { key: 'work', title: 'Progress', empty: 'No tasks', rows: [] })]);
  expect(paint(false, false).querySelector('[data-nc-working-kind="watch"]')).toBeTruthy();
  expect(paint(false, true).querySelector('[data-nc-working-kind="flow"]')).toBeTruthy();
  const rows = paint(true, true).querySelectorAll('[data-nc-working-kind]');
  expect([...rows].map(row => row.getAttribute('data-nc-working-kind'))).toEqual(['watch', 'flow']);
});
