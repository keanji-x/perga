import type { ReactNode } from 'react';
import type { CodeSource } from './language.ts';

export type CodeTheme = 'light' | 'dark';

export type ReadOnlyCodeSelection = Readonly<{
  line: number;
  endLine: number;
  text: string;
  rect: Readonly<{ left: number; top: number; right: number; bottom: number }>;
  clear: () => void;
}>;

export type ReadOnlyCodeProps = Readonly<{
  text: string;
  source: CodeSource;
  /** Replaces the default copy control in both the fallback and the editor toolbar. */
  copyAction?: ReactNode;
  theme?: CodeTheme;
  highlightLines?: Readonly<{ start: number; end: number }>;
  highlightRequest?: number;
  wrapLines?: boolean;
  scrollHighlight?: boolean;
  onSelectionChange?: (selection: ReadOnlyCodeSelection | null) => void;
}>;
