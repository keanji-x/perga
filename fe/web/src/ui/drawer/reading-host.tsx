import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import styles from './reading-host.module.css';
import centeredStyles from './centered-composer.module.css';

/** UI-owned mounting ports. The host owns geometry; readers own navigation and
 * scroll controls. Refs are read after layout, including after a portal move. */
export type ReadingHostPorts = Readonly<{
  /** Stable presentation identity within one reader, including host remounts. */
  key: string;
  navigation?: RefObject<HTMLElement | null>;
  overlay?: RefObject<HTMLElement | null>;
  /** Owning layout host and its scroll viewport, used to measure footer height budgets without cross-layer DOM probing. */
  surface?: RefObject<HTMLElement | null>;
  scroll?: RefObject<HTMLElement | null>;
}>;

export type ReadingHostFrame = Readonly<{
  surface: HTMLElement;
  height: number;
  reservedAbove: number;
}>;

/** Measure the owning reading host's height and vertical space above `footerItem`
 * (header plus any notices or controls between the scroll viewport and `footerItem`). */
export function measureReadingHostFrame(
  ports: ReadingHostPorts | null,
  footerItem: HTMLElement | null,
): ReadingHostFrame | null {
  const surface = ports?.surface?.current ?? null;
  if (surface === null) return null;
  const surfaceRect = surface.getBoundingClientRect();
  if (surfaceRect.height <= 0) return null;
  const scroll = ports?.scroll?.current ?? null;
  const scrollRect = scroll?.getBoundingClientRect() ?? null;
  const hasScroll = scrollRect !== null && scrollRect.width > 0;
  const headerHeight = hasScroll ? Math.max(0, Math.round(scrollRect.top - surfaceRect.top)) : 0;
  const itemRect = footerItem?.getBoundingClientRect() ?? null;
  const footerLeading = hasScroll && itemRect !== null && itemRect.height > 0
    ? Math.max(0, Math.round(itemRect.top - scrollRect.bottom))
    : 0;
  return { surface, height: surfaceRect.height, reservedAbove: headerHeight + footerLeading };
}
type ReadingHostElement = HTMLElement & { ncReadingHost?: ReadingHostPorts };

/** A local registration belongs to this DOM host, so nested/side readers resolve
 * their nearest owner and a removed host leaves no global registry behind. */
export function registerReadingHost(node: HTMLElement, ports: ReadingHostPorts): () => void {
  const host = node as ReadingHostElement;
  host.ncReadingHost = ports;
  return () => { if (host.ncReadingHost === ports) delete host.ncReadingHost; };
}
export function readingHostAround(inside: Element | null): ReadingHostPorts | null {
  let resolved: ReadingHostPorts | null = null;
  for (let node = inside; node !== null; node = node.parentElement) {
    const ports = (node as ReadingHostElement).ncReadingHost;
    if (ports === undefined) continue;
    if (resolved === null) {
      resolved = ports;
      continue;
    }
    if (ports.key !== resolved.key) break;
    if (
      (resolved.navigation === undefined && ports.navigation !== undefined)
      || (resolved.overlay === undefined && ports.overlay !== undefined)
      || (resolved.surface === undefined && ports.surface !== undefined)
      || (resolved.scroll === undefined && ports.scroll !== undefined)
    ) {
      resolved = {
        key: resolved.key,
        navigation: resolved.navigation ?? ports.navigation,
        overlay: resolved.overlay ?? ports.overlay,
        surface: resolved.surface ?? ports.surface,
        scroll: resolved.scroll ?? ports.scroll,
      };
    }
  }
  return resolved;
}
export function useReadingHostRef<T extends HTMLElement>(ports: ReadingHostPorts, observed?: RefObject<T | null>) {
  return useCallback((node: T | null) => {
    if (observed !== undefined) observed.current = node;
    if (node === null) return;
    const unregister = registerReadingHost(node, ports);
    return () => { unregister(); if (observed?.current === node) observed.current = null; };
  }, [ports, observed]);
}

/** In-flow counterpart of Drawer. It supplies the same reader ports without
 * declaring a Drawer overlay or hiding the surrounding page's panel. */
export function EmbeddedReadingHost({ id, label, hidden, children, footer, centeredFooter = false }: Readonly<{
  centeredFooter?: boolean; id: string | undefined; label: string; hidden: boolean; children: ReactNode; footer: ReactNode;
}>) {
  const navigation = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const region = useRef<HTMLElement>(null);
  const ports = useMemo(() => ({ key: 'embedded', navigation, overlay, surface: region, scroll }), []);
  const hostRef = useReadingHostRef(ports, region);
  const wasHidden = useRef(hidden);
  useLayoutEffect(() => {
    const revealed = wasHidden.current && !hidden;
    wasHidden.current = hidden;
    const node = region.current;
    if (!revealed || node === null) return;
    // Give focus a destination when an outgoing control loses it during the move.
    const { activeElement, body } = node.ownerDocument;
    if (activeElement === body || activeElement?.closest('[inert], [hidden]') != null) {
      node.focus({ preventScroll: true });
    }
  }, [hidden]);
  return <section ref={hostRef} className={`${styles.host} ${centeredFooter ? `${styles.centered} ${centeredStyles.page}` : ''}`} data-nc-centered-footer={centeredFooter ? '' : undefined} aria-label={label} tabIndex={-1} hidden={hidden} data-nc-embedded-reading="" data-nc-conversation-region={hidden ? undefined : id}>
      <h2 className={styles.title}>{label}</h2>
      <div className={`${styles.viewport} ${centeredFooter ? centeredStyles.column : ''}`}>
        <div ref={scroll} className={styles.scroll} data-nc-drawer-scroll={hidden ? undefined : ''}><div className={styles.column}>{children}</div></div>
        <div ref={overlay} className={styles.overlay} data-nc-chat-scroll-overlay={hidden ? undefined : ''} />
      </div>
      <div className={`${styles.footer} ${centeredStyles.composer} ${centeredFooter ? centeredStyles.column : centeredStyles.compact}`}>{footer}</div>
      <div ref={navigation} className={styles.navigation} />
    </section>;
}

/** Component-scoped lifecycle handshake; the nearest layout host accepts it. */
export const DRAWER_REGISTER_EVENT = 'nc-drawer-register';
export type DrawerRegistration = { accept: (release: () => void) => void };
