import { markdownExcerpt } from '../../../../../core/markdown/public.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { ProseBlock, type ReportTextContext } from '../document/content.tsx';
import styles from './pinned.module.css';

const MAX_BYTES = 4096;

export function PinnedContext({ markdown, context }: {
  markdown: string; context: ReportTextContext;
}) {
  const [collapsed, setCollapsed] = useState(false);
  if (markdown === '') return null;
  const bytes = new TextEncoder().encode(markdown).length;
  return <section className={styles.zone} aria-label="Pinned context">
    <button type="button" className={styles.header} aria-expanded={!collapsed}
      aria-label={collapsed ? 'Expand pinned context' : 'Collapse pinned context'}
      onClick={() => setCollapsed(!collapsed)}>
      <span className={styles.pin} title="Pinned to context"><Icon name="book-open" size="xs" /></span>
      {collapsed && <span className={styles.excerpt}>{markdownExcerpt(markdown)}</span>}
      <span className={styles.meta}>
        <span className={styles.budget} title={`${bytes} / ${MAX_BYTES} UTF-8 bytes`}
          data-nc-level={bytes >= MAX_BYTES * 0.9 ? 'warning' : undefined}>
          {(bytes / 1024).toFixed(1)} / 4 KB
        </span>
        <span className={styles.chevron}><Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size="xs" /></span>
      </span>
    </button>
    {!collapsed && <div className={styles.body}>
      <ProseBlock {...context} markdown={markdown} blockId={null} density="compact" />
    </div>}
  </section>;
}
