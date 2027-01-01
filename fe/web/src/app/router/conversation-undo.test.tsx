import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { serializeMessageWithRefs } from '../../../../core/domain/perga-ref.ts';
import { ConversationProvider, useConversationCommands, type ConversationRegistry } from '../conversations/public.tsx';
import { useConversationUndo } from './conversation-undo.tsx';

afterEach(cleanup);

it.each(['image', 'reference', 'new edit'])('protects the draft and restores the full message (%s)', async kind => {
  const image = { id: 'image', contentType: 'image/png', size: 1, url: '/image' };
  const ref = { kind: 'session' as const, sessionId: 'ses_original' };
  let registry!: ConversationRegistry;
  let finish!: () => void;
  function Probe() {
    registry = useConversationCommands();
    const undo = useConversationUndo('s', {
      undoTargets: new Map([[1, { action: 'reset_context', turnId: 't', expectedEpoch: 1 }]]),
      recover: (_, done) => { finish = done!; },
    }, () => {});
    return <><button onClick={() => undo.request(1, {
      text: serializeMessageWithRefs([ref], 'original'), attachments: [image],
    })}>Request</button>{undo.dialog}</>;
  }
  render(<ConversationProvider><Probe /></ConversationProvider>);
  const draft = kind === 'reference' ? { text: '', attachments: [], refs: [{ ...ref, sessionId: 'ses_draft' }] }
    : { text: '', attachments: [{ ...image, id: 'draft' }] };
  await act(() => registry.editComposer('s', () => draft));
  fireEvent.click(screen.getByText('Request'));
  expect(screen.getByRole('button', { name: 'Undo & keep draft' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Undo & replace draft' }));
  if (kind === 'new edit') await act(() => registry.editComposer('s', () => ({ ...draft, refs: [ref] })));
  act(finish);
  expect(registry.composerOf('s')).toEqual(kind === 'new edit' ? { ...draft, refs: [ref] }
    : { text: 'original', attachments: [image], refs: [ref] });
});
