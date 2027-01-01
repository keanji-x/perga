import { useLayoutEffect, useRef } from 'react';
import { notifyDrawerHost } from '../../../ui/drawer/reading-host.tsx';
import { PageHeader, PageTitle } from '../../../ui/page-header/public.tsx';
import { LoadingStatus } from '../../../ui/loading-status/public.tsx';
import styles from './page.module.css';

/** A selected route without detail yet; it grants no Track actions or capabilities. */
export function TrackPending({ reserveDrawer = false }: { reserveDrawer?: boolean }) {
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = page.current;
    if (!reserveDrawer || node === null) return;
    notifyDrawerHost(node, true);
    return () => notifyDrawerHost(node, true);
  }, [reserveDrawer]);
  return <section ref={page} className={styles.page} data-nc-track-page=""
    data-nc-drawer-open={reserveDrawer ? '' : undefined} data-nc-drawer-resizable={reserveDrawer ? '' : undefined} aria-busy="true">
    <PageHeader className={styles.workHeader} title={<PageTitle>Track</PageTitle>} />
    <LoadingStatus padded>Loading track…</LoadingStatus>
  </section>;
}
