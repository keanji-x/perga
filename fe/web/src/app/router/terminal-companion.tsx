import type { ReactNode } from 'react';
import type { TerminalWorkbench } from '../../features/track/workbench/public.tsx';
import type { DrawerCompanionSlot } from '../../ui/drawer/public.tsx';
import { CardFrame } from '../../ui/card-frame/public.tsx';
import { useState } from '../../ui/state/public.ts';
import styles from './terminal-companion.module.css';

/** App joins independent chat and Track owners without cross-feature imports. */
export function TerminalCompanion({ workbench, visible, sideOpen, slot, renderSide, renderTerminal }: {
  workbench: TerminalWorkbench;
  visible: boolean;
  sideOpen: boolean;
  slot: DrawerCompanionSlot;
  renderSide: (retained: boolean) => ReactNode;
  renderTerminal: (terminalVisible: boolean) => ReactNode;
}) {
  const liveKind: 'terminal' | 'side' | null = workbench.open ? 'terminal' : sideOpen ? 'side' : null;
  const [lastKind, setLastKind] = useState<'terminal' | 'side'>(() => liveKind ?? 'terminal');
  if (liveKind !== null && liveKind !== lastKind) setLastKind(liveKind);
  const activeKind = liveKind ?? lastKind;
  const showTerminal = activeKind === 'terminal';
  const shown = visible && (liveKind !== null || slot.present);
  const sideRetained = shown && !showTerminal;
  const terminalShown = shown && showTerminal;
  return <CardFrame
    role="region"
    className={`${styles.companion} ${showTerminal ? '' : styles.discussion}`}
    hidden={!shown}
    inert={!shown}
    aria-label="Track workbench"
  >
    {sideOpen && <div className={styles.tabs} role="group" aria-label="Discussion and terminal">
      <button type="button" data-nc-action="tertiary" aria-pressed={!workbench.open} onClick={workbench.suspend}>Discussion</button>
      <button type="button" data-nc-action="tertiary" aria-pressed={workbench.open} onClick={() => workbench.reveal()}>Terminal</button>
    </div>}
    <div className={styles.content} hidden={showTerminal} inert={showTerminal}>{renderSide(sideRetained)}</div>
    <div className={styles.content} hidden={!showTerminal}>{renderTerminal(terminalShown)}</div>
  </CardFrame>;
}
