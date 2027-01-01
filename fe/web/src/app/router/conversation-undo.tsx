import { composerContentFromSentMessage, isComposerEmpty, isSameComposer, type ComposerContent } from '../../../../core/domain/conversation-composer.ts';
import type { ConversationTurn } from '../../../../core/domain/conversation.ts';
import type { ConversationStore } from '../conversations/contracts.ts';
import { useConversationCommands } from '../conversations/public.tsx';
import { Button } from '../../ui/button/public.tsx';
import { Dialog } from '../../ui/dialog/public.tsx';
import { HStack, VStack } from '../../ui/layout/public.tsx';
import { useCommittedCallback } from '../../ui/state/committed-callback.ts';
import { useState } from '../../ui/state/public.ts';

export function useConversationUndo(sessionId: string | null, store: Pick<ConversationStore, 'undoTargets' | 'recover'>,
  focus: (id: string) => void) {
  const registry = useConversationCommands();
  const [pending, setPending] = useState<{
    sessionId: string; itemId: number; epoch: number; refill: ComposerContent; draft: ComposerContent;
  } | null>(null);
  const request = useCommittedCallback(sessionId, (itemId: number, source: Pick<ConversationTurn, 'text' | 'attachments'>) => {
    const target = store.undoTargets.get(itemId);
    if (sessionId === null || target === undefined) return;
    setPending({ sessionId, itemId, epoch: target.expectedEpoch,
      refill: composerContentFromSentMessage(source.text, source.attachments), draft: registry.composerOf(sessionId) });
  });
  if (pending === null) return { request, dialog: null };
  const target = store.undoTargets.get(pending.itemId);
  if (sessionId !== pending.sessionId || target?.expectedEpoch !== pending.epoch) {
    setPending(null);
    return { request, dialog: null };
  }

  const close = () => setPending(null);
  const confirm = (replace: boolean) => {
    close();
    store.recover(target, () => {
      // An edit made after opening the dialog always wins.
      if (replace) registry.editComposer(pending.sessionId, current => isSameComposer(current, pending.draft) ? pending.refill : current);
      focus(pending.sessionId);
    });
  };
  const hasDraft = !isComposerEmpty(pending.draft);
  const dialog = <Dialog purpose="info" origin={{ kind: 'surface-center' }} open title="Undo this message?" onClose={close}>
    <VStack gap={3}>
      <p>Rolls back conversation context before this message. Workspace files and external side effects are not reverted.</p>
      {hasDraft && <p>You have an unsent draft. Keep it or replace it with this message?</p>}
      <HStack justify="end" gap={2} wrap="wrap">
        <Button label="Cancel" variant="ghost" onClick={close} />
        {hasDraft && <Button label="Undo & keep draft" onClick={() => confirm(false)} />}
        <Button label={hasDraft ? 'Undo & replace draft' : 'Undo'} variant="primary" onClick={() => confirm(true)} />
      </HStack>
    </VStack>
  </Dialog>;
  return { request, dialog };
}
