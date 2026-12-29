import { disambiguateFilePaths } from '../../../../../core/domain/report-file-layout.ts';
import { ContextItem } from '../../../ui/panel-card/context.tsx';
import { PanelModule } from '../../../ui/panel-card/public.tsx';
import styles from './recent-files.module.css';

const SHORT_PREFIX_MAX_CHARS = 10;

export function RecentFiles({ paths, onOpen, inline = false }: Readonly<{
  paths: readonly string[];
  inline?: boolean;
  onOpen: (path: string) => void;
}>) {
  if (paths.length === 0) return null;
  const items = disambiguateFilePaths(paths);
  const list = (
      <ul className={`${styles.list} ${inline ? styles.context : ''}`} data-nc-recent-files="" aria-label={inline ? "Recently opened files" : undefined}>
        {items.map(({ path, prefix, name }) => {
          const hasTrailingSlash = prefix.endsWith('/');
          const prefixBody = hasTrailingSlash ? prefix.slice(0, -1) : prefix;
          const shortPrefix = Array.from(prefix).length <= SHORT_PREFIX_MAX_CHARS;
          const label = prefix === '' ? name : <span className={styles.disambiguated}>
            {prefixBody !== '' && <span className={`${styles.prefix} ${shortPrefix ? styles.prefixShort : ''}`}>{prefixBody}</span>}
            {hasTrailingSlash && <span className={styles.separator}>/</span>}
            <span className={styles.basename}>{name}</span>
          </span>;
          return (
            <li key={path} className={styles.item}>
              {inline ? <ContextItem icon="file" label={label} companion={{ suffix: 'Recent' }} buttonProps={{ 'aria-label': `Open ${path}`,
                title: `Recently opened: ${path}`, onClick: () => onOpen(path) }} /> : <button
                type="button"
                className={styles.row}
                aria-label={`Open ${path}`}
                title={path}
                onClick={() => onOpen(path)}
              >
                <span className={styles.name}>{label}</span>
              </button>}
            </li>
          );
        })}
      </ul>
  );
  return inline ? list : <PanelModule title="Recent files" icon="file">{list}</PanelModule>;
}
