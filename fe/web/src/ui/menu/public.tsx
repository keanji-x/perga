import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Fragment, useEffect, useLayoutEffect, useRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import { Button } from '../button/public.tsx';
import { useRovingTabindex } from '../focus/public.ts';
import { useSurfacePresence } from '../motion/surface-presence.ts';
import { readSurfaceFrame } from '../motion/geometry.ts';
import { Icon } from '../icon/public.tsx';
import { LayerDepthProvider } from '../layer/public.tsx';
import { overlaySide, type Alignment, type Placement } from '../overlay/placement.ts';
import { overlayStyles as overlay, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { useState } from '../state/public.ts';
import styles from './menu.module.css';

type MenuButton = ComponentProps<typeof Button> & { 'data-nc-tone'?: string };

export function DropdownMenu({ button, children, items, placement = 'below', alignment = 'start', menuWidth,
  isMenuOpen, onOpenChange, hasChevron = true,
}: {
  button: MenuButton;
  children?: ReactNode;
  items?: readonly MenuEntry[];
  placement?: Placement;
  alignment?: Alignment;
  menuWidth?: CSSProperties['width'];
  isMenuOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  hasChevron?: boolean;
}) {
  const [internalOpen, setOpen] = useState(false);
  const open = isMenuOpen ?? internalOpen;
  const surface = useOverlay(open);
  const triggered = useRef(false);
  if (!open) triggered.current = false;
  const disabled = button.isDisabled || button.disabled || button.busy;
  return <BaseMenu.Root open={open} modal={false} disabled={disabled} onOpenChange={(next, details) => {
    if (!surface.canDismiss(details)) return;
    triggered.current = next;
    if (isMenuOpen === undefined) setOpen(next);
    onOpenChange?.(next);
  }}>
    <BaseMenu.Trigger ref={surface.setTrigger} render={<Button {...button} data-nc-variant={button.variant}
      endContent={button.endContent ?? (hasChevron && !button.isIconOnly ? <Icon name="chevron-down" size="sm" /> : undefined)} />} />
    <LayerDepthProvider>
      <MenuSurface surface={surface} open={open} programmatic={open && !triggered.current} side={overlaySide(placement)} align={alignment}
        width={menuWidth} label={button.label}>{items === undefined ? children : renderEntries(items)}</MenuSurface>
    </LayerDepthProvider>
  </BaseMenu.Root>;
}

function MenuSurface({ surface, open, programmatic = false, side, align, width, label, children }: {
  surface: ReturnType<typeof useOverlay>;
  open: boolean;
  programmatic?: boolean;
  side: BaseMenu.Positioner.Props['side'];
  align: Alignment;
  width?: CSSProperties['width'];
  label: string;
  children: ReactNode;
}) {
  useOverlayLift(open, surface);
  const { mounted, popup } = surface;
  useLayoutEffect(() => {
    const menu = popup.current;
    if (!programmatic || !mounted || !menu) return;
    const doc = menu.ownerDocument;
    const previousFocus = doc.activeElement;
    let active = true;
    // A controlled opening has no Base UI trigger event to select its first item.
    queueMicrotask(() => {
      if (active && menu.isConnected && menu.hasAttribute('data-open') && doc.activeElement === previousFocus) {
        menu.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true });
      }
    });
    return () => { active = false; };
  }, [mounted, popup, programmatic]);
  return <BaseMenu.Portal container={surface.container}>
    <BaseMenu.Positioner ref={surface.positioner} inert={!open} aria-hidden={!open || undefined} positionMethod="fixed" className={overlay.positioner} side={side} align={align}>
      <BaseMenu.Popup ref={surface.setPopup} aria-label={label} className={`${overlay.paper} ${styles.menu}`} style={{ inlineSize: width }}>
        {children}
      </BaseMenu.Popup>
    </BaseMenu.Positioner>
  </BaseMenu.Portal>;
}

type ItemProps = {
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  endContent?: ReactNode;
  onClick?: ComponentProps<typeof BaseMenu.Item>['onClick'];
  variant?: 'default' | 'destructive';
  isDisabled?: boolean;
  hasCloseOnSelect?: boolean;
  className?: string;
};

export function DropdownMenuItem({ label, description, icon, endContent, onClick, variant, isDisabled,
  hasCloseOnSelect = true, className }: ItemProps) {
  return <BaseMenu.Item className={[overlay.item, variant === 'destructive' && styles.destructive, className].filter(Boolean).join(' ')}
    label={typeof label === 'string' ? label : undefined}
    data-nc-variant={variant} disabled={isDisabled} closeOnClick={hasCloseOnSelect} onClick={onClick}>
    {icon}
    <span className={styles.copy}><span>{label}</span>{description != null && <span className={styles.description}>{description}</span>}</span>
    {endContent}
  </BaseMenu.Item>;
}

export function DropdownMenuDivider() {
  return <BaseMenu.Separator className={styles.divider} />;
}

export function DropdownMenuSubMenu({ label, children, icon, isDisabled }: {
  label: string; children: ReactNode; icon?: ReactNode; isDisabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const surface = useOverlay(open);
  return <BaseMenu.SubmenuRoot open={open} onOpenChange={(next, details) => {
    if (surface.canDismiss(details)) setOpen(next);
  }}>
    <BaseMenu.SubmenuTrigger disabled={isDisabled} label={label} ref={surface.setTrigger} className={overlay.item}>
      {icon}<span className={styles.copy}>{label}</span><Icon name="chevron-right" size="sm" />
    </BaseMenu.SubmenuTrigger>
    <LayerDepthProvider>
      <MenuSurface surface={surface} open={open} side="inline-end" align="start" label={label}>{children}</MenuSurface>
    </LayerDepthProvider>
  </BaseMenu.SubmenuRoot>;
}

type MenuEntry = ItemProps | { type: 'divider' };

function renderEntries(items: readonly MenuEntry[]) {
  return items.map((item, index) => 'type' in item
    ? <DropdownMenuDivider key={index} />
    : <DropdownMenuItem key={index} {...item} />);
}

export function MoreMenu({ items, alignment, ...button }: Pick<MenuButton, 'label' | 'size' | 'variant'> & {
  alignment?: Alignment;
  items: readonly MenuEntry[];
}) {
  return <DropdownMenu alignment={alignment} items={items} button={{ ...button, isIconOnly: true, icon: <Icon name="more" size="sm" /> }} />;
}

export interface MenuItem { label: string; labelContent?: ReactNode; onSelect: () => void; disabled?: boolean; icon?: ReactNode; current?: boolean; separatorBefore?: boolean }
export interface MenuTriggerProps { ref: (element: HTMLButtonElement | null) => void; onClick: () => void; 'aria-haspopup': 'menu'; 'aria-expanded': boolean }
export interface MenuProps {
  items: readonly MenuItem[];
  trigger: (props: MenuTriggerProps) => ReactNode;
  wrapClassName?: string; menuClassName?: string; itemClassName?: string;
  emptyState?: ReactNode; emptyClassName?: string;
  /** Optional visual class for the semantic boundary before an action group. */
  separatorClassName?: string;
}

export function Menu({ items, trigger, wrapClassName, menuClassName, itemClassName, emptyState, emptyClassName, separatorClassName }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [retained, setRetained] = useState(false);
  const anchor = useRef<HTMLSpanElement | null>(null);
  const placement = useRef<HTMLDivElement | null>(null);
  const surface = useRef<HTMLUListElement | null>(null);
  const present = open || retained;
  useSurfacePresence({ parts: { kind: 'single', primary: { element: surface, readFrame: () => readSurfaceFrame(placement.current) } },
    geometry: { kind: 'lift', origin: { kind: 'anchor', anchor: { ref: anchor }, unavailable: 'surface-center' } },
    open, present, enabled: true, onExited: () => setRetained(false) });
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeAndRestoreFocus = () => { setOpen(false); triggerRef.current?.focus(); };
  const activate = (index: number) => {
    const item = items[index];
    if (!open || !item || item.disabled) return;
    closeAndRestoreFocus();
    item.onSelect();
  };
  const { activeIndex, setActiveIndex, getItemProps } = useRovingTabindex<HTMLButtonElement>({
    itemCount: items.length, onActivate: activate, onEscape: closeAndRestoreFocus,
    getLabel: (index) => items[index]?.label ?? '',
  });
  useEffect(() => { if (open && items.length > 0) setActiveIndex(0); }, [items.length, open, setActiveIndex]);
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && !wrapperRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open, setOpen]);
  return <div className={wrapClassName} ref={wrapperRef}>
    <span ref={anchor} style={{ display: 'inline-flex', maxWidth: '100%' }}>{trigger({ ref: (element) => { triggerRef.current = element; }, onClick: () => { setRetained(true); setOpen((value) => !value); }, 'aria-haspopup': 'menu', 'aria-expanded': open })}</span>
    {present && <div ref={placement} className={menuClassName} inert={!open} aria-hidden={!open || undefined}
      style={{ display: 'grid', padding: 0, border: 0, background: 'transparent', boxShadow: 'none', overflow: 'visible' }}>
    <ul ref={surface} className={menuClassName} role="menu" inert={!open} aria-hidden={!open || undefined}
      style={{ position: 'relative', inset: 'auto', translate: 'none', width: '100%', maxHeight: 'inherit', margin: 0 }}>
      {items.length === 0 ? <li className={emptyClassName}>{emptyState}</li> : items.map((item, index) => {
        const props = getItemProps(index);
        return <Fragment key={`${item.label}:${index}`}>
          {item.separatorBefore && <li role="separator" className={separatorClassName} />}
          <li role="none"><button
          ref={props.ref} type="button" role="menuitem" tabIndex={props.tabIndex}
          className={`${itemClassName ?? ''}${index === activeIndex ? ' is-active' : ''}`.trim() || undefined}
          onKeyDown={open ? props.onKeyDown : undefined} onClick={() => activate(index)} onMouseMove={() => { if (open) setActiveIndex(index); }}
          aria-current={item.current ? 'page' : undefined}
          aria-disabled={item.disabled || undefined} aria-label={item.labelContent === undefined ? undefined : item.label}>{item.icon}{item.labelContent ?? item.label}</button></li>
        </Fragment>;
      })}
    </ul></div>}
  </div>;
}
