import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { ChronologyFold, ChronologyLine } from '../../../ui/thread/chronology.tsx';
import type { ConversationSystemEntry } from '../../../../../core/domain/conversation.ts';
import { InputCopy } from './input-copy.tsx';
import styles from './thread.module.css';

export function SystemDisclosure({ turn, copyText }: Readonly<{
  turn: ConversationSystemEntry;
  copyText: ((text: string) => Promise<void>) | undefined;
}>) {
  const [open, setOpen] = useState(false);
  const mark = <span data-nc-system-icon=""><Icon name="info" size="xs" /></span>;
  // Show the kernel's entry count when its observation includes one.
  const meta = turn.quiet ? /(?:\((\d+ entries)\)\.| · (Epoch \d+))$/.exec(turn.text) : null;
  const detail = meta?.[1] ?? meta?.[2];
  return <div data-nc-turn="system" data-nc-chronology="" title={turn.text}>
    {turn.quiet ? <ChronologyLine mark={mark}>
      <span>{turn.label}</span>{detail !== undefined && <> · <code className={styles.systemMeta}>{detail}</code></>}
    </ChronologyLine> : <ChronologyFold mark={mark} summary={turn.label} open={open} onOpenChange={setOpen}>
      <div className={styles.systemResult} data-nc-detail={turn.id}>
        <p className={styles.systemDetail}>{turn.text}</p>
        {copyText !== undefined && <InputCopy id={turn.id} text={turn.text} copyText={copyText} />}
      </div>
    </ChronologyFold>}
  </div>;
}
