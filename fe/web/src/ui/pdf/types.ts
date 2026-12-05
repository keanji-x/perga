import type { SelectionAnchorRect } from '../selection-action/public.tsx';

export type PdfSelection = Readonly<{
  page: number;
  text: string;
  rect: SelectionAnchorRect;
  clear: () => void;
}>;

export type PdfViewerProps = Readonly<{
  url: string;
  downloadUrl?: string;
  title: string;
  mode?: 'full' | 'preview';
  onLoad?: (info: Readonly<{ pageCount: number }>) => void;
  onError?: (reason: 'password' | 'failed') => void;
  onSelectionChange?: (selection: PdfSelection | null) => void;
}>;
