import { useLayoutEffect } from 'react';

/** A null page leaves the title to the enclosing route. */
export function useDocumentTitle(page: string | null, areaName?: string) {
  useLayoutEffect(() => {
    if (page === null) return;
    document.title = [page, areaName, 'Perga'].filter(Boolean).join(' · ');
    return () => { document.title = 'Perga'; };
  }, [page, areaName]);
}
