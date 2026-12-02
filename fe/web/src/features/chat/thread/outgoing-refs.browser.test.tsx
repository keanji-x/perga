import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import '../../../styles/entry.css';
import { serializeMessageWithRefs, type PergaRef } from '../../../../../core/domain/perga-ref.ts';
import { OutgoingMessage } from './outgoing-message.tsx';

afterEach(() => {
  cleanup();
});

it('renders serialized mixed PergaRefs as clickable typed chips above the user comment', async () => {
  const onOpenRef = vi.fn<(ref: PergaRef) => void>();
  const refs: readonly PergaRef[] = [
    {
      kind: 'report',
      trackId: 'trk_demo',
      blockId: 'b_25ab',
      heading: '核心判断',
      quote: '真相源被锁死在 JSON 里',
    },
    {
      kind: 'file',
      path: 'prototypes/equity/model.py',
      line: 12,
      endLine: 18,
      quote: 'gross_margin = 0.735',
    },
  ];
  const serialized = serializeMessageWithRefs(refs, '毛利率下调到 67% 重算一次');

  render(<OutgoingMessage speaker="you" text={serialized} mobile={false} onOpenRef={onOpenRef} />);

  expect(screen.getByText('毛利率下调到 67% 重算一次')).toBeTruthy();
  const reportChip = screen.getByRole('button', { name: /核心判断/ });
  const fileChip = screen.getByRole('button', { name: /model\.py/ });

  await userEvent.click(reportChip);
  expect(onOpenRef).toHaveBeenNthCalledWith(1, refs[0]);

  await userEvent.click(fileChip);
  expect(onOpenRef).toHaveBeenNthCalledWith(2, refs[1]);
});

it('renders non-navigable entity refs as static cards without dead buttons', () => {
  const onOpenRef = vi.fn<(ref: PergaRef) => void>();
  const serialized = serializeMessageWithRefs(
    [{ kind: 'entity', id: 'nvda.gross_margin', label: 'FY27E 毛利率' }],
    '核对毛利率定义',
  );
  render(<OutgoingMessage speaker="you" text={serialized} mobile={false} onOpenRef={onOpenRef} />);
  expect(screen.getByText('FY27E 毛利率')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /FY27E 毛利率/ })).toBeNull();
});
