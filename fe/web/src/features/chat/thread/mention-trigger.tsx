import { EmptyState } from '../../../ui/empty-state/public.tsx';
import type { ComposerToken } from '../../../ui/composer/editor.ts';
import type { ComposerTrigger } from '../../../ui/composer/trigger.ts';
import { Icon } from '../../../ui/icon/public.tsx';
// The `@` menu over plugin guides and available Area tags, reports and blocks.
// The caller owns the search scope; this feature owns rows, chips and answer freshness.

import { useMemo, useRef } from 'react';

import { fileMentionQueryStart, mentionQueryOf, sentMentionParts, type MentionKind, type MentionSearch, type MentionSuggestion } from '../../../../../core/domain/mentions.ts';
import styles from './mention-trigger.module.css';

/** Group headings follow the order of the returned suggestions. */
const GROUP_HEADING: Readonly<Record<MentionKind, string>> = Object.freeze({
  template: 'Templates',
  tag: 'Tags',
  track: 'Tracks',
  block: 'Blocks',
  plugin: 'Plugins',
  memory: 'Memory',
  file: 'Files',
});

const ITEM_MARKER: Readonly<Record<MentionKind, string>> = Object.freeze({
  template: ':', tag: '#', track: '/', block: '>', plugin: '+', memory: '@', file: '@',
});

/** Coalesce keystrokes before requesting backend suggestions. */
export const MENTION_SEARCH_DELAY_MS = 120;

type MentionCategory = Readonly<{
  kind: MentionKind; label: string; detail: string; prefix: string;
}>;

type MentionItem = Readonly<{
  id: string;
  label: string;
  auxiliaryData: Readonly<{ group?: string; suggestion: MentionSuggestion; preview: boolean }>
    | Readonly<{ category: MentionCategory; more: boolean }>;
}>;

type MentionSource = Readonly<{
  search: (query: string) => Promise<readonly MentionItem[]>;
  cancel: () => void;
}>;

function categoryItems(suggestions: readonly MentionSuggestion[], memoryEnabled: boolean, filesEnabled: boolean): MentionItem[] {
  return ([
    { kind: 'template', label: 'Templates', detail: 'Track starting point', prefix: '@:' },
    { kind: 'file', label: 'Files', detail: 'Search or browse paths', prefix: '@file:' },
    { kind: 'plugin', label: 'Plugins', detail: 'Plugin guides', prefix: '@+' },
    { kind: 'tag', label: 'Tags', detail: 'Group of tracks', prefix: '@#' },
    { kind: 'track', label: 'Tracks', detail: 'Full report', prefix: '@/' },
    { kind: 'block', label: 'Blocks', detail: 'Report section', prefix: '@>' },
    { kind: 'memory', label: 'Memory', detail: 'Area and global notes', prefix: '@memory:' },
  ] satisfies MentionCategory[]).filter(category =>
    (category.kind !== 'memory' || memoryEnabled) && (category.kind !== 'file' || filesEnabled),
  ).flatMap((category): MentionItem[] => {
    const examples = suggestions.filter((suggestion) => suggestion.kind === category.kind).slice(0, 2);
    return [
      { id: `category:${category.kind}`, label: category.label, auxiliaryData: { category, more: false } },
      ...examples.map((suggestion) => itemOf(suggestion, true)),
      ...(examples.length === 0 ? [] : [{
        id: `more:${category.kind}`, label: `More ${category.label}`, auxiliaryData: { category, more: true },
      }]),
    ];
  });
}

function itemOf(suggestion: MentionSuggestion, preview = false): MentionItem {
  return {
    id: suggestion.id,
    label: suggestion.label,
    auxiliaryData: { ...(preview ? {} : { group: GROUP_HEADING[suggestion.kind] }), suggestion, preview },
  };
}

/**
 * The chip a pick becomes: its `value` is what the composer serializes, so the sent text holds
 * the source's `insert` exactly; the reader sees the short `chip` form instead.
 */
export function mentionToken(suggestion: MentionSuggestion): ComposerToken {
  return { value: suggestion.insert, label: suggestion.chip };
}

/** Abort superseded requests and publish only the latest search's answer. */
export function createMentionSource(search: MentionSearch, delayMs: number, memoryEnabled = true, filesEnabled = false): MentionSource {
  type Attempt = { timer: ReturnType<typeof setTimeout> | null; controller: AbortController };
  let current: Attempt | null = null;
  const cancel = () => {
    if (current === null) return;
    if (current.timer !== null) clearTimeout(current.timer);
    current.controller.abort();
    current = null;
  };
  return {
    cancel,
    search(query) {
      cancel();
      const attempt: Attempt = { timer: null, controller: new AbortController() };
      current = attempt;
      return new Promise<MentionItem[]>((resolve, reject) => {
        const answer = (items: MentionItem[]) => {
          if (current === attempt) resolve(items);
        };
        attempt.timer = setTimeout(() => {
          attempt.timer = null;
          search(query, attempt.controller.signal).then(
            (suggestions) => { answer(query === '' ? categoryItems(suggestions, memoryEnabled, filesEnabled) : suggestions.map((suggestion) => itemOf(suggestion))); },
            (error: unknown) => {
              if (current !== attempt) return;
              if (filesEnabled && mentionQueryOf(query).kind === 'file') {
                reject(error instanceof Error ? error : new Error('File lookup failed.', { cause: error }));
              }
              else answer(query === '' ? categoryItems([], memoryEnabled, filesEnabled) : []);
            },
          );
        }, delayMs);
      });
    },
  };
}

function MentionRow({ suggestion, preview }: { suggestion: MentionSuggestion; preview: boolean }) {
  return (
    <span className={styles.item} data-nc-mention={suggestion.kind}>
      {preview && <span className={styles.itemMarker} aria-hidden="true">
        {ITEM_MARKER[suggestion.kind]}
      </span>}
      {suggestion.continueQuery === true && <Icon name="folder" size="xs" />}
      <span className={styles.label}>{preview && suggestion.kind === 'tag' ? suggestion.label.slice(1) : suggestion.label}
        {suggestion.continueQuery === true ? '/' : null}
      </span>
      {suggestion.detail !== null && <span className={styles.detail}>{suggestion.detail}</span>}
    </span>
  );
}

function CategoryRow({ category }: { category: MentionCategory }) {
  return (
    <span className={`${styles.item} ${styles.categoryHead}`} data-nc-mention-category={category.kind}>
      <span className={styles.categoryTitle}>{category.label}</span>
      <span className={styles.description}>{category.detail}</span>
    </span>
  );
}

function MoreRow({ category }: { category: MentionCategory }) {
  return <span className={`${styles.item} ${styles.more}`}>
    <span aria-hidden="true">…</span>
    <span className={styles.visuallyHidden}>More {category.label}</span>
  </span>;
}

export function mentionTrigger(source: MentionSource, filesEnabled = false): ComposerTrigger {
  return {
    character: '@',
    menuLabel: 'Mention',
    restore: text => sentMentionParts(text).map(part =>
      part.trackId && part.label ? { value: part.text, label: part.label } : part.text),
    queryStart: filesEnabled ? fileMentionQueryStart : undefined,
    requiresSelection: filesEnabled ? query => mentionQueryOf(query).kind === 'file' : undefined,
    cancel: source.cancel,
    async search(query) {
      return (await source.search(query)).map(({ id, label, auxiliaryData: data }) => 'category' in data
        ? { id, label, content: data.more ? <MoreRow category={data.category} /> : <CategoryRow category={data.category} />,
          replacement: { text: data.category.prefix, continueQuery: true } }
        : { id, label, group: data.group, content: <MentionRow suggestion={data.suggestion} preview={data.preview} />,
          replacement: data.suggestion.continueQuery === true
            ? { text: data.suggestion.insert, continueQuery: true }
            : mentionToken(data.suggestion) });
    },
    empty: <EmptyState icon={<Icon name="search" />} title="No matches"
      description="Try another keyword or reference type." variant="compact" />,
    error: filesEnabled ? <EmptyState icon={<Icon name="folder" />} title="Files unavailable"
      description="Check the directory and try again." variant="compact" /> : undefined,
  };
}

/** Each new query sees the current scope. Changing workspaces also discards a menu already on screen. */
export function useMentionTrigger(search: MentionSearch | null, memoryEnabled = true, fileSearch?: MentionSearch): ComposerTrigger | undefined {
  const searchRef = useRef(search);
  searchRef.current = search;
  const enabled = search !== null;
  return useMemo(() => {
    if (!enabled) return undefined;
    const latest: MentionSearch = (query, signal) => searchRef.current?.(query, signal) ?? Promise.resolve([]);
    const filesEnabled = fileSearch !== undefined;
    return mentionTrigger(createMentionSource(latest, MENTION_SEARCH_DELAY_MS, memoryEnabled, filesEnabled), filesEnabled);
  }, [enabled, memoryEnabled, fileSearch]);
}
