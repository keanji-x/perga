import { useId, type ReactNode } from 'react';
import { useCollapsible } from '../../../ui/collapsible/public.tsx';
import type { Conversation } from '../../../../../core/domain/conversation.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { ListText } from '../../../ui/list-typography/public.tsx';
import { SpringRotation } from '../../../ui/motion/rotation.tsx';
import { companionLayout } from '../../../ui/panel-card/context.tsx';
import styles from './groups.module.css';

/** Shared archive membership and independent disclosures for every conversation history surface. */
export function ConversationGroups({ conversations, children, emptyActive, enabled = true, context = false, variant = 'panel' }: Readonly<{
  conversations: readonly Conversation[];
  children: (rows: readonly Conversation[]) => ReactNode;
  emptyActive: ReactNode;
  enabled?: boolean;
  context?: boolean;
  variant?: 'panel' | 'mobile-page';
}>) {
  if (!enabled) return children(conversations);
  const active = conversations.filter(row => row.archivedAt == null);
  const archived = conversations.filter(row => row.archivedAt != null);
  const activeList = active.length === 0 ? emptyActive : children(active);
  if (archived.length === 0) return activeList;
  return <>
    {context ? activeList : <ConversationGroup title="Active" label="Active conversations" rows={active} defaultIsOpen variant={variant}>
      {activeList}
    </ConversationGroup>}
    <ConversationGroup title="Archived" label="Archived conversations" rows={archived} defaultIsOpen={false} variant={variant} context={context}>
      {children(archived)}
    </ConversationGroup>
  </>;
}

function ConversationGroup({ title, label, rows, defaultIsOpen, variant, context = false, children }: Readonly<{
  title: string;
  label: string;
  rows: readonly Conversation[];
  defaultIsOpen: boolean;
  context?: boolean;
  variant: 'panel' | 'mobile-page';
  children: ReactNode;
}>) {
  const contentId = useId();
  const disclosure = useCollapsible({ isCollapsible: { defaultIsOpen } });
  const chevron = <SpringRotation className={context ? companionLayout('action') : styles.chevron} angle={disclosure.isOpen ? 90 : 0}>
    <Icon name="chevron-right" size="sm" />
  </SpringRotation>;
  const headingClass = context
    ? `${companionLayout('row')} ${companionLayout('heading')} ${styles.archivedHeading}`
    : `${styles.heading} ${variant === 'mobile-page' ? styles.mobileHeading : ''}`;
  return <section className={context ? styles.archived : styles.group} aria-label={label}>
    <button type="button" className={headingClass} aria-label={label}
      aria-expanded={disclosure.isOpen} aria-controls={contentId} onClick={disclosure.toggle}>
      {chevron}
      {context ? <span className={companionLayout('eyebrow')}>{title} · {rows.length}</span> : <>
        <ListText tone="section">{title}</ListText>
        <ListText tone="count">{rows.length}</ListText>
      </>}
    </button>
    <div id={contentId} hidden={!disclosure.isOpen}>{disclosure.isOpen && children}</div>
  </section>;
}
