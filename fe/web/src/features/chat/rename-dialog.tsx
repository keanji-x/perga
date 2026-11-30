import { useRef, type FormEvent } from 'react';
import { conversationDisplayTitle, type Conversation } from '../../../../core/domain/conversation.ts';
import { writeFailureText, type FailureTable, type WriteFailure } from '../../../../core/domain/failure-class.ts';
import { Button } from '../../ui/button/public.tsx';
import { Dialog } from '../../ui/dialog/public.tsx';
import { TextInput } from '../../ui/field/public.tsx';
import { HStack, VStack } from '../../ui/layout/public.tsx';
import { OperationFeedback, useOperationFeedback } from '../../ui/operation-feedback/public.tsx';
import { useState } from '../../ui/state/public.ts';

const failures: FailureTable<WriteFailure> = Object.freeze({
  rules: Object.freeze([Object.freeze({ status: Object.freeze([400, 403, 404, 409, 422]), is: 'refused' as const })]),
  unauthorized: 'refused',
  otherwise: 'unknown',
});

export function RenameConversationDialog({ conversation, onRename, onClose }: Readonly<{
  conversation: Conversation;
  onRename: (sessionId: string, title: string) => Promise<void>;
  onClose: () => void;
}>) {
  const currentTitle = conversationDisplayTitle(conversation).trim();
  const [draft, setDraft] = useState(currentTitle);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const feedback = useOperationFeedback();
  const title = draft.trim();
  const displayTitle = conversationDisplayTitle({ ...conversation, title });
  const canSave = title !== '' && title !== currentTitle && title !== conversation.title;
  const close = () => { if (!saveInFlight.current) onClose(); };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveInFlight.current || !canSave) return;
    saveInFlight.current = true;
    setSaving(true);
    try {
      const saved = await feedback.run(Promise.resolve().then(() => onRename(conversation.id, title)),
        writeFailureText(failures, { refused: 'The conversation was not renamed.', unknown: 'The rename is unconfirmed.' }));
      if (saved) onClose();
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  return <Dialog purpose="form" origin={{ kind: 'surface-center' }} open title="Rename conversation"
    onClose={close} initialFocusRef={inputRef} hideClose={saving}>
    <VStack as="form" gap={3} onSubmit={event => { void submit(event); }}>
      <TextInput ref={inputRef} label="Conversation title" value={draft} onChange={setDraft} isDisabled={saving} required
        description={title === displayTitle ? undefined : `The Primary conversation will display “${displayTitle}”.`} />
      <OperationFeedback feedback={feedback} />
      <HStack justify="end" gap={2}>
        <Button label="Cancel" variant="ghost" onClick={close} isDisabled={saving} />
        <Button label="Save" type="submit" variant="primary" busy={saving} isDisabled={!canSave} />
      </HStack>
    </VStack>
  </Dialog>;
}
