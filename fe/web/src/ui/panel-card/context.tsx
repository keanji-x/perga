import { Button } from '../button/public.tsx';
import type { ActivityState } from '../activity-indicator/public.tsx';
import { useId, type ButtonHTMLAttributes, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { useCollapsible } from '../collapsible/public.tsx';
import { DropdownMenu } from '../menu/public.tsx';
import { Icon, type IconName } from '../icon/public.tsx';
import { ListText } from '../list-typography/public.tsx';
import { SpringRotation } from '../motion/rotation.tsx';
import grid from './companion.module.css';
import styles from './context.module.css';

type GroupContent = ReactNode | ((open: boolean) => ReactNode);

/** Companion grid slots for controls whose content is owned by a feature. */
export function companionLayout(slot: 'row' | 'heading' | 'eyebrow' | 'icon' | 'label' | 'name' | 'suffix' | 'status' | 'action'): string {
  return grid[slot];
}

/** One line and one optional overflow menu. Callers own content, actions and metadata. */
export function ContextItem({ icon, label, metadata, trailing, buttonProps, menu, menuLabel, selected = false, unread = false, companion }: Readonly<{
  icon: IconName | ReactElement;
  label: ReactNode;
  metadata?: ReactNode;
  trailing?: ReactNode;
  buttonProps: ButtonHTMLAttributes<HTMLButtonElement>;
  menu?: ReactNode;
  menuLabel?: string;
  selected?: boolean;
  unread?: boolean;
  companion?: Readonly<{ child?: boolean; suffix?: ReactNode; disclosure?: ReactNode; activity?: ActivityState }>;
}>) {
  const menuButton = menu === undefined ? null : <DropdownMenu button={{
    label: menuLabel ?? 'More options', icon: <Icon name="more" size="sm" />, isIconOnly: true,
    variant: 'ghost', size: 'sm', className: companion === undefined ? styles.trigger : grid.trigger,
  }} alignment="end" menuWidth="max-content">{menu}</DropdownMenu>;
  const glyph = typeof icon === 'string' ? <Icon name={icon} size="sm" /> : icon;
  if (companion !== undefined) return <div className={`${grid.row} ${companion.child ? grid.child : ''} ${selected ? styles.selected : ''}`}>
    <button {...buttonProps} type="button" className={grid.open} data-nc-companion-activity={companion.activity}
      data-nc-companion-emphasized={selected || unread || undefined}>
      <span className={companion.child ? grid.rail : grid.icon} aria-hidden="true">{companion.child ? null : glyph}</span>
      <span className={grid.label}>
        <span className={grid.name}>{label}</span>
        {companion.suffix === undefined ? null : <span className={grid.suffix}>{companion.suffix}</span>}
      </span>
      {metadata}
      <span className={grid.status} aria-hidden="true">{trailing}</span>
    </button>
    {menuButton !== null && <span className={`${grid.menu} ${companion.disclosure === undefined ? grid.action : grid.branchMenu}`}>{menuButton}</span>}
    {companion.disclosure}
  </div>;
  return <div className={`${styles.item} ${selected ? styles.selected : ''}`}>
    <button {...buttonProps} type="button" className={`${styles.open} ${menu === undefined ? '' : styles.withMenu} ${trailing === undefined ? '' : styles.withTrailing}`}>
      {glyph}
      <ListText tone="primary" emphasis={unread ? 'medium' : undefined} className={styles.name}>{label}</ListText>
      {metadata}
      {trailing === undefined ? null : <span className={styles.trailing} aria-hidden="true">{trailing}</span>}
    </button>
    {menu !== undefined && <span className={styles.menu}>
      {menuButton}
    </span>}
  </div>;
}

/** Shared group title, disclosure, spacing and optional host action.
 * A content callback lets the owner admit or retain content from the current open state. */
export function ContextGroup({ title, children, collapsible = false, open, onOpenChange, count, action, secondaryAction, secondaryActionVisibility = 'intent', actionVisibility = 'intent', collapsedIndicator, companion }: Readonly<{
  title: string;
  children: GroupContent;
  /** Controls mode preserves a region heading, including when header actions are absent. */
  collapsible?: boolean | 'controls';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  count?: number;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  collapsedIndicator?: ReactNode;
  secondaryActionVisibility?: 'intent' | 'always';
  actionVisibility?: 'intent' | 'always';
  companion?: 'conversations' | 'section' | 'workbench';
}>) {
  if (companion === 'conversations') return <section aria-label={title}>
    <div className={`${grid.row} ${grid.heading}`}>
      <h2 className={grid.eyebrow}>{title}</h2>
      <span className={grid.status}>{secondaryAction}</span>
      <span className={grid.action}>{action}</span>
    </div>
    <div className={grid.scroll}>{typeof children === 'function' ? children(true) : children}</div>
  </section>;
  const heading = <ListText as="h2" tone="secondary" emphasis="medium" className={styles.title}>
    {title}{count === undefined ? null : ` · ${count}`}
  </ListText>;
  const actions = <span className={styles.actionRail}>
    {secondaryAction === undefined ? null : <span className={`${styles.action} ${secondaryActionVisibility === 'always' ? styles.alwaysAction : ''}`}>{secondaryAction}</span>}
    {action === undefined ? null : <span className={`${styles.action} ${actionVisibility === 'always' ? styles.alwaysAction : ''}`}>{action}</span>}
  </span>;
  if (collapsible) return <GroupDisclosure title={title} heading={heading} actions={actions} collapsedIndicator={collapsedIndicator} open={open} onOpenChange={onOpenChange}
    companion={companion}>{children}</GroupDisclosure>;
  return <section className={styles.group} aria-label={title}>
    <div className={styles.head}>{heading}{actions}</div>
    {typeof children === 'function' ? children(true) : children}
  </section>;
}

/** Collapsible groups retain ordinary children; callback children own their mounting policy. */
function GroupDisclosure({ title, heading, actions, collapsedIndicator, children, open, onOpenChange, companion }: Readonly<{
  title: string;
  heading: ReactNode;
  actions: ReactNode;
  collapsedIndicator?: ReactNode;
  children: GroupContent;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  companion?: 'section' | 'workbench';
}>) {
  const headingId = useId();
  const indicatorId = useId();
  const contentId = useId();
  const disclosure = useCollapsible({ isCollapsible: {
    defaultIsOpen: open ?? false,
    isOpen: onOpenChange === undefined ? undefined : open,
    onOpenChange,
  } });
  const content = <div id={contentId} hidden={!disclosure.isOpen}>
    {typeof children === 'function' ? children(disclosure.isOpen) : children}
  </div>;
  if (companion === 'section') {
    const showIndicator = !disclosure.isOpen && collapsedIndicator != null;
    return <section className={grid.workspace} aria-label={title}>
      <div className={`${grid.row} ${grid.heading}`}>
        <h2 id={headingId} className={grid.eyebrow}>{title}</h2>
        {showIndicator && <span id={indicatorId} className={`${grid.status} ${grid.collapsedIndicator}`}>{collapsedIndicator}</span>}
        <button type="button" className={`${grid.open} ${grid.fullToggle}`} aria-labelledby={headingId}
          aria-describedby={showIndicator ? indicatorId : undefined}
          aria-expanded={disclosure.isOpen} aria-controls={contentId} onClick={disclosure.toggle}>
          <SpringRotation className={grid.action} angle={disclosure.isOpen ? 90 : 0}><Icon name="chevron-right" size="sm" /></SpringRotation>
        </button>
      </div>
      {content}
    </section>;
  }
  if (companion === 'workbench') return <section className={`${styles.group} ${grid.workspace}`} aria-label={title}>
    <div className={`${grid.row} ${grid.heading}`}><p className={grid.eyebrow}>Workspace</p></div>
    <div className={grid.row}>
      <h2 className={grid.workbenchHeading}>
        <button type="button" className={`${grid.open} ${grid.fullToggle}`} aria-expanded={disclosure.isOpen}
          aria-controls={contentId} onClick={disclosure.toggle}>
          <span className={grid.icon}><Icon name="terminal" size="sm" /></span>
          <span className={grid.name}>{title}</span>
          <SpringRotation className={grid.action} angle={disclosure.isOpen ? 90 : 0}>
            <Icon name="chevron-right" size="sm" />
          </SpringRotation>
        </button>
      </h2>
      <span className={grid.workbenchActions}>{actions}</span>
    </div>
    {content}
  </section>;
  return <section className={styles.group} aria-label={title}>
    <div className={`${styles.head} ${styles.disclosureHead}`}>
      <div className={styles.disclosureHeading}>
        <div id={headingId}>{heading}</div>
        {!disclosure.isOpen && collapsedIndicator !== undefined && <span id={indicatorId}>{collapsedIndicator}</span>}
      </div>
      <button type="button" className={styles.disclosureToggle} aria-labelledby={headingId}
        aria-describedby={!disclosure.isOpen && collapsedIndicator !== undefined ? indicatorId : undefined}
        aria-expanded={disclosure.isOpen} aria-controls={contentId} onClick={disclosure.toggle}>
        <SpringRotation className={styles.endSlot} angle={disclosure.isOpen ? 90 : 0}><Icon name="chevron-right" size="sm" /></SpringRotation>
      </button>
      <span className={styles.disclosureActions}>{actions}</span>
    </div>
    {content}
  </section>;
}

/** Shared card inset and an optional fallback toolbar when the host has no action header. */
export function ContextFrame({ children, action, companion = false }: { children: ReactNode; action?: ReactNode; companion?: boolean }) {
  return <div className={`${styles.frame} ${companion ? grid.frame : ''}`}>
    {action === undefined ? null : <div className={styles.frameHead}><span className={styles.frameAction}>{action}</span></div>}{children}
  </div>;
}

/** Same system action box as row menus and disclosure slots. */
export function ContextAction({ label, tooltip, icon, onClick, companion = false, isDisabled = false }: {
  label: string; tooltip?: string; icon: IconName; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; companion?: boolean; isDisabled?: boolean;
}) {
  return <Button label={label} tooltip={tooltip} icon={<Icon name={icon} size="sm" />} isIconOnly variant="ghost" size="sm" isDisabled={isDisabled}
    className={companion ? grid.trigger : styles.trigger} onClick={onClick} />;
}

export function ContextBranchToggle({ label, title, controls, expanded, onToggle }: {
  label: string; title?: string; controls: string; expanded: boolean; onToggle: () => void;
}) {
  return <button type="button" className={grid.action} title={title} aria-label={label} aria-controls={controls} aria-expanded={expanded} onClick={onToggle}>
    <SpringRotation className={grid.icon} angle={expanded ? 90 : 0}><Icon name="chevron-right" size="sm" /></SpringRotation>
  </button>;
}

export function ContextMoreRow({ label, onClick }: { label: string; onClick: () => void }) {
  return <li className={`${grid.row} ${grid.child} ${grid.more}`}>
    <button type="button" className={grid.open} onClick={onClick}>
      <span className={grid.rail} aria-hidden="true" />
      <span className={grid.name}>{label}</span>
    </button>
  </li>;
}

/** Shared eight-row scroll bound. Headers and their actions stay outside the list. */
export function ContextList({ className, companion = false, ...props }: Readonly<HTMLAttributes<HTMLUListElement> & { companion?: boolean }>) {
  return <ul {...props} className={[styles.list, companion && grid.list, className].filter(Boolean).join(' ')} />;
}
