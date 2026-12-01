import { List, ListItem } from '../list/public.tsx';
import { EmptyState, type EmptyStateSchema } from '../empty-state/public.tsx';
import { useId, type ReactNode } from 'react';

import { MobileHeader } from '../mobile-header/public.tsx';
import { VisuallyHidden } from '../visually-hidden/public.tsx';
import styles from './mobile-list.module.css';

/* Each projection marker channel is its own opt-in prop: a rest-prop spread reaches only the outermost element, and unconditional marking would put row markers in trees whose view model has none. The attribute names are literals because `ui/**` may not import `core/view/panel.ts`. */

export function MobileListPage({
  title, backLabel, onBack, actions, children, moduleMarker, titleFieldMarker,
}: Readonly<{
  title: string;
  backLabel?: string;
  onBack?: () => void;
  actions?: ReactNode;
  children: ReactNode;
  /** The value of `data-nc-module` on this page's container; omit on a page that is not a row module. */
  moduleMarker?: string;
  /** The value of `data-nc-field` on this page's heading, which `MobileHeader` owns. */
  titleFieldMarker?: string;
}>) {
  return (
    <div
      className={styles.page}
      {...(moduleMarker === undefined ? {} : { 'data-nc-module': moduleMarker })}
    >
      <MobileHeader
        title={title}
        backLabel={backLabel}
        onBack={onBack}
        actions={actions}
        titleFieldMarker={titleFieldMarker}
      />
      <div className={styles.content}>{children}</div>
    </div>
  );
}

export function MobileListGroup({ label, children, appearance = 'grouped' }: Readonly<{ label: string; children: ReactNode; appearance?: 'grouped' | 'plain' }>) {
  return <div role="group" aria-label={label} className={`${styles.group} ${appearance === 'plain' ? styles.plain : ''}`}>{children}</div>;
}

export function MobileList({ title, children, className }: Readonly<{ title?: string; children: ReactNode; className?: string }>) {
  return (
    <section className={styles.section}>
      {title !== undefined && <h3>{title}</h3>}
      <List className={[styles.list, className].filter(Boolean).join(' ')} density="balanced">{children}</List>
    </section>
  );
}

export function MobileListEmpty({ fieldMarker, ...content }: EmptyStateSchema & Readonly<{ fieldMarker?: string }>) {
  return <li className={styles.empty}><EmptyState {...content} variant="compact" titleFieldMarker={fieldMarker} /></li>;
}

export function MobileListItem({
  title, titleContent, meta, startContent, ariaLabel, nested = false, titleVariant = 'interface', onSelect,
  hint, accessibleDescription, rowMarker, rowActionMarker, titleFieldMarker,
}: Readonly<{
  title: string;
  meta?: ReactNode;
  startContent?: ReactNode;
  ariaLabel?: string;
  /** Visually nests a second-level row while keeping one flat, touch-friendly list. */
  nested?: boolean;
  /** Document titles use the report's editorial typography; utility rows stay sans. */
  titleVariant?: 'interface' | 'document';
  onSelect?: () => void;
  /** A pointer tooltip for the row. */
  hint?: string;
  /** Describes the action when present and the list item otherwise. */
  accessibleDescription?: string;
  /** The value of `data-nc-row` on the root `<li>`. */
  rowMarker?: string;
  /** The value of `data-nc-row-action` on the root `<li>`; it shares the element with `rowMarker` because it is a host annotation, not a content marker. */
  rowActionMarker?: string;
  /** The value of `data-nc-field` on the visible title span; the `<li>` already carries `data-nc-row` and may hold only one content marker. */
} & (
  | { titleContent?: never; titleFieldMarker?: string }
  /** Custom title content cannot replace a projection's verbatim title field. */
  | { titleContent: ReactNode; titleFieldMarker?: never }
)>) {
  const metaLabel = typeof meta === 'string' || typeof meta === 'number' ? String(meta) : null;
  const descriptionId = `${useId()}-mobile-row-description`;
  const descriptionSlot = accessibleDescription === undefined
    ? null
    : <VisuallyHidden id={descriptionId}>{accessibleDescription}</VisuallyHidden>;

  return (
    <ListItem
      className={`${styles.item} ${onSelect === undefined ? styles.itemStatic : ''}` +
        `${nested ? ` ${styles.itemNested}` : ''}`}
      label={(
        <span
          className={`${styles.itemTitle} ${titleVariant === 'document' ? styles.itemTitleDocument : ''}`}
          {...(titleFieldMarker === undefined ? {} : { 'data-nc-field': titleFieldMarker })}
        >
          {titleContent ?? title}
        </span>
      )}
      startContent={startContent}
      onClick={onSelect}
      aria-label={ariaLabel ?? (metaLabel === null ? undefined : `${title}, ${metaLabel}`)}
      aria-describedby={descriptionSlot === null ? undefined : descriptionId}
      endContent={meta === undefined && descriptionSlot === null ? undefined : <>
        {meta !== undefined && <span className={styles.meta}>{meta}</span>}
        {descriptionSlot}
      </>}
      {...(rowMarker === undefined ? {} : { 'data-nc-row': rowMarker })}
      {...(rowActionMarker === undefined ? {} : { 'data-nc-row-action': rowActionMarker })}
      title={hint}
    />
  );
}
