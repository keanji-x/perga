import type { Conversation } from '../../../../core/domain/conversation.ts';
import { sessionLinkUrl, trackReportLinkUrl } from '../../../../core/domain/report.ts';
import { Icon } from '../../ui/icon/public.tsx';
import { DropdownMenuItem, DropdownMenuSubMenu } from '../../ui/menu/public.tsx';
import { useCopyText } from '../../ui/operation-feedback/use-copy-text.ts';

// Keep feedback on the row or header after the menu closes.
export function useConversationCopy(session: Pick<Conversation, 'id' | 'trackId' | 'isLead'> | null, disabled = false) {
  const { copy, status } = useCopyText(session?.id ?? '', 2000);
  const menu = session !== null && <DropdownMenuSubMenu label="Copy" isDisabled={disabled}>
    {session.isLead && <DropdownMenuItem label="Track link" description="Mail goes to Primary on open Tracks"
      icon={<Icon name="link" size="sm" />} onClick={() => void copy(trackReportLinkUrl(session.trackId))} />}
    <DropdownMenuItem label="Conversation link" icon={<Icon name="link" size="sm" />}
      onClick={() => void copy(sessionLinkUrl(session.id))} />
    <DropdownMenuItem label="Conversation ID" icon={<Icon name="copy" size="sm" />}
      onClick={() => void copy()} />
  </DropdownMenuSubMenu>;
  return { menu, status };
}
