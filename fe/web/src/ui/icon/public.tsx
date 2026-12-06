import type { ComponentType } from 'react';
import { Archive, Forward, Copy, Check, CheckCheck, CornerDownLeft, ChartColumn, Compass, Download, ExternalLink, Search, Square, ArrowLeft, ArrowRight, ArrowUp, BookOpen, Bot, CalendarDays, ChevronDown, ChevronLeft, ChevronRight, Ellipsis, File, Folder, FolderOpen, Info, Keyboard, Link2, ListChecks, Maximize, Menu, MessageSquare, Minus, Minimize, Monitor, Moon, NotebookPen, Palette, PanelLeft, PanelRight, Paperclip, Pencil, Pin, Plus, RefreshCw, RotateCcw, Shield, SlidersHorizontal, SquareTerminal, Settings, Sun, Wrench, Trash2, TriangleAlert, Undo2, X, Icon as LucideIcon, type LucideProps } from 'lucide-react';
import { PROVIDER_GLYPHS, type GlyphNode } from './provider-glyphs.ts';
import styles from './icon.module.css';

function SvgGlyph({ nodes, ...props }: LucideProps & { nodes: readonly GlyphNode[] }) {
  return <LucideIcon {...props} iconNode={nodes.map(node => [node.tag, { ...node.attributes }])} />;
}

const glyphs = Object.freeze({
  'chevron-down': (props: LucideProps) => <ChevronDown {...props} />,
  'chevron-left': (props: LucideProps) => <ChevronLeft {...props} />,
  'chevron-right': (props: LucideProps) => <ChevronRight {...props} />,
  'panel-left': (props: LucideProps) => <PanelLeft {...props} />,
  'panel-right': (props: LucideProps) => <PanelRight {...props} />,
  'arrow-left': (props: LucideProps) => <ArrowLeft {...props} />,
  'arrow-right': (props: LucideProps) => <ArrowRight {...props} />,
  'arrow-up': (props: LucideProps) => <ArrowUp {...props} />,
  'plus': (props: LucideProps) => <Plus {...props} />,
  'minus': (props: LucideProps) => <Minus {...props} />,
  'external-link': (props: LucideProps) => <ExternalLink {...props} />,
  'download': (props: LucideProps) => <Download {...props} />,
  'delete': (props: LucideProps) => <Trash2 {...props} />,
  'stop': (props: LucideProps) => <Square {...props} />,
  'close': (props: LucideProps) => <X {...props} />,
  'more': (props: LucideProps) => <Ellipsis {...props} />,
  'chat': (props: LucideProps) => <MessageSquare {...props} />,
  'primary': (props: LucideProps) => <Compass {...props} />,
  'folder': (props: LucideProps) => <Folder {...props} />,
  'folder-open': (props: LucideProps) => <FolderOpen {...props} />,
  'search': (props: LucideProps) => <Search {...props} />,
  'chart': (props: LucideProps) => <ChartColumn {...props} />,
  'book-open': (props: LucideProps) => <BookOpen {...props} />,
  'notebook-pen': (props: LucideProps) => <NotebookPen {...props} />,
  'file': (props: LucideProps) => <File {...props} />,
  'calendar': (props: LucideProps) => <CalendarDays {...props} />,
  'share': (props: LucideProps) => <Forward {...props} />,
  'copy': (props: LucideProps) => <Copy {...props} />,
  'check-all': (props: LucideProps) => <CheckCheck {...props} />,
  'check': (props: LucideProps) => <Check {...props} />,
  'edit': (props: LucideProps) => <Pencil {...props} />,
  'undo': (props: LucideProps) => <Undo2 {...props} />,
  'return': (props: LucideProps) => <CornerDownLeft {...props} />,
  'link': (props: LucideProps) => <Link2 {...props} />,
  'agent': (props: LucideProps) => <Bot {...props} />,
  'terminal': (props: LucideProps) => <SquareTerminal {...props} />,
  'settings': (props: LucideProps) => <Settings {...props} />,
  'palette': (props: LucideProps) => <Palette {...props} />,
  'keyboard': (props: LucideProps) => <Keyboard {...props} />,
  'info': (props: LucideProps) => <Info {...props} />,
  'warning': (props: LucideProps) => <TriangleAlert {...props} />,
  'sun': (props: LucideProps) => <Sun {...props} />,
  'moon': (props: LucideProps) => <Moon {...props} />,
  'monitor': (props: LucideProps) => <Monitor {...props} />,
  'refresh': (props: LucideProps) => <RefreshCw {...props} />,
  'tools': (props: LucideProps) => <Wrench {...props} />,
  'tasks': (props: LucideProps) => <ListChecks {...props} />,
  'pin': (props: LucideProps) => <Pin {...props} />,
  'paperclip': (props: LucideProps) => <Paperclip {...props} />,
  'fullscreen': (props: LucideProps) => <Maximize {...props} />,
  'compact': (props: LucideProps) => <Minimize {...props} />,
  'menu': (props: LucideProps) => <Menu {...props} />,
  'reset': (props: LucideProps) => <RotateCcw {...props} />,
  'archive': (props: LucideProps) => <Archive {...props} />,
  'shield': (props: LucideProps) => <Shield {...props} />,
  'sliders': (props: LucideProps) => <SlidersHorizontal {...props} />,
  'claude': (props: LucideProps) => <SvgGlyph {...props} nodes={PROVIDER_GLYPHS.claude} />,
  'codex': (props: LucideProps) => <SvgGlyph {...props} nodes={PROVIDER_GLYPHS.codex} />,
} satisfies Readonly<Record<string, ComponentType<LucideProps>>>);

export type IconName = keyof typeof glyphs;

/** Every icon uses the same Lucide SVG renderer, theme size and stroke contract. */
export function Icon({ name, size = 'md', tone, className }: {
  name: IconName;
  size?: 'xs' | 'sm' | 'md';
  tone?: 'accent' | 'error' | 'secondary';
  className?: string;
}) {
  const Glyph = glyphs[name];
  return <Glyph strokeWidth={1.5} className={[styles[size], tone && styles[tone], className].filter(Boolean).join(' ')}
    aria-hidden="true" focusable="false" />;
}
