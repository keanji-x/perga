import { useEffect, useRef } from 'react';
import { MARKDOWN_CODE_HIGHLIGHT_LIMITS } from '../code/language.ts';
import { useState } from '../state/public.ts';
import { hasExternalCssReference, stripExternalSvgResources, type PreviewTheme } from './fence-preview.ts';
import { enqueueMermaidRender } from './mermaid-queue.ts';
import { readPreviewTheme, usePreviewScheme } from './preview-theme.ts';
import styles from './markdown.module.css';

const RESOURCE_TAGS = Object.freeze(['img', 'image', 'script', 'iframe', 'object', 'embed', 'foreignObject']);

class MermaidImageError extends Error {}

type CssValue = string | string[];
type StyledItem = {
  style?: CssValue;
  styles?: CssValue;
  textStyles?: CssValue;
  labelStyle?: CssValue;
  cssStyles?: CssValue;
  cssCompiledStyles?: CssValue;
  fill?: string;
  bgColor?: string;
  borderColor?: string;
  fontColor?: string;
  lineColor?: string;
  textColor?: string;
};
type DiagramEntries<T> = Map<string, T> | Record<string, T> | T[];
type StyleEntries = DiagramEntries<StyledItem | CssValue> | string;
type PreviewDatabase = {
  getClasses?(): DiagramEntries<StyledItem>;
  getVertices?(): DiagramEntries<StyledItem & { img?: string }>;
  getEdges?(): (StyledItem[] & { defaultStyle?: CssValue }) | Map<string, StyledItem> | Record<string, StyledItem>;
  getEdgeStyles?(): StyleEntries;
  getStyles?(): StyleEntries;
  getStyleData?(): unknown;
  getConfig?(): unknown;
  getNodes?(): DiagramEntries<StyledItem>;
  getSubGraphs?(): DiagramEntries<StyledItem>;
  getBlocksFlat?(): StyledItem[];
  getStates?(): DiagramEntries<StyledItem>;
  getEntities?(): DiagramEntries<StyledItem>;
  getRequirements?(): DiagramEntries<StyledItem>;
  getElements?(): DiagramEntries<StyledItem>;
  getActors?(): DiagramEntries<{ properties?: Record<string, unknown> }>;
  getBoxes?(): StyledItem[];
  getMessages?(): { type: number; message?: string }[];
  LINETYPE?: { RECT_START: number };
  getC4ShapeArray?(): StyledItem[];
  getBoundaries?(): StyledItem[];
  getRels?(): StyledItem[];
};

function entries<T>(collection: DiagramEntries<T> | undefined): T[] {
  if (Array.isArray(collection)) return collection;
  if (collection instanceof Map) return [...collection.values()];
  return Object.values(collection ?? {});
}

function hasExternalStyle(style: StyledItem | CssValue | undefined): boolean {
  if (typeof style === 'string') return hasExternalCssReference(style);
  if (Array.isArray(style)) return style.some(hasExternalStyle);
  return style !== null && typeof style === 'object' && [
    style.style, style.styles, style.textStyles, style.labelStyle, style.cssStyles, style.cssCompiledStyles,
    style.fill, style.bgColor, style.borderColor, style.fontColor, style.lineColor, style.textColor,
  ].some(hasExternalStyle);
}

function hasExternalCssInValue(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') return hasExternalCssReference(value);
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) return value.some(item => hasExternalCssInValue(item, seen));
  if (value instanceof Map || value instanceof Set) {
    for (const item of value.values()) {
      if (hasExternalCssInValue(item, seen)) return true;
    }
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Object.values(value).some(item => hasExternalCssInValue(item, seen));
}

function checkDiagramResources(db: PreviewDatabase, config: unknown): void {
  const vertices = entries(db.getVertices?.());
  const actors = entries(db.getActors?.());
  if (vertices.some(vertex => vertex.img) || actors.some(actor => {
    const icon = actor.properties?.icon;
    return icon && (typeof icon !== 'string' || !icon.trim().startsWith('@'));
  })) {
    throw new MermaidImageError('Mermaid previews cannot display external images.');
  }

  // Mermaid attaches class rules before drawing. Inline styles also enter the
  // live scratch SVG, so inspect the parsed style fields before render().
  const edges = db.getEdges?.();
  const styleCollections: (StyleEntries | undefined)[] = [
    db.getClasses?.(), vertices, edges, db.getEdgeStyles?.(), db.getStyles?.(),
    db.getNodes?.(), db.getSubGraphs?.(), db.getBlocksFlat?.(), db.getStates?.(),
    db.getEntities?.(), db.getRequirements?.(), db.getElements?.(), db.getBoxes?.(),
    db.getC4ShapeArray?.(), db.getBoundaries?.(), db.getRels?.(),
  ];
  const rectStart = db.LINETYPE?.RECT_START;
  // Sequence diagrams store rect fill values among the messages.
  const sequenceBackgrounds = rectStart === undefined ? [] : db.getMessages?.()
    .filter(message => message.type === rectStart).map(message => message.message) ?? [];
  const defaultEdgeStyle = Array.isArray(edges) ? edges.defaultStyle : undefined;
  const unsafeStyles = styleCollections.some(collection => typeof collection === 'string'
    ? hasExternalCssReference(collection)
    : entries(collection).some(hasExternalStyle));
  if (unsafeStyles || hasExternalStyle(defaultEdgeStyle) || sequenceBackgrounds.some(hasExternalStyle)
    || hasExternalCssInValue(config) || hasExternalCssInValue(db.getConfig?.())
    || hasExternalCssInValue(db.getStyleData?.())) {
    throw new MermaidImageError('Mermaid previews cannot load external resources.');
  }
}

export async function sanitizeMermaidSvg(svg: string) {
  const { default: purify } = await import('dompurify');
  const root = purify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [...RESOURCE_TAGS],
    ADD_ATTR: ['dominant-baseline', 'text-anchor', 'xmlns', 'xmlns:xlink'],
    RETURN_DOM: true,
  })?.firstElementChild;
  if (root?.localName !== 'svg') throw new Error('Mermaid did not produce an SVG.');
  stripExternalSvgResources(root);
  return new XMLSerializer().serializeToString(root);
}

function mermaidTheme(theme: PreviewTheme) {
  // Mermaid derives colors with a parser that expects sRGB, while Perga uses OKLCH.
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const pixel = canvas.getContext('2d', { willReadFrequently: true });
  function color(name: string, fallback: string) {
    if (pixel === null || !theme.tokens[name]) return fallback;
    pixel.clearRect(0, 0, 1, 1);
    pixel.fillStyle = theme.tokens[name];
    pixel.fillRect(0, 0, 1, 1);
    return `#${Array.from(pixel.getImageData(0, 0, 1, 1).data.slice(0, 3), value =>
      value.toString(16).padStart(2, '0')).join('')}`;
  }
  const paper = color('--paper', '#ffffff');
  const text = color('--text', '#222222');
  const textSecondary = color('--text-2', '#555555');
  return {
    darkMode: theme.scheme === 'dark',
    background: color('--bg', '#ffffff'),
    primaryColor: paper,
    primaryTextColor: text,
    primaryBorderColor: color('--accent', '#3955b8'),
    secondaryColor: color('--bg', '#f5f5f5'),
    secondaryTextColor: text,
    tertiaryColor: paper,
    tertiaryTextColor: text,
    lineColor: textSecondary,
    textColor: text,
    fontFamily: theme.tokens['--font-sans'] || 'sans-serif',
  };
}

async function renderDiagram(code: string, scheme: PreviewTheme['scheme'], signal: AbortSignal) {
  const { default: engine } = await import('mermaid');
  return enqueueMermaidRender(async () => {
    if (signal.aborted) return null;
    engine.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
      maxTextSize: MARKDOWN_CODE_HIGHLIGHT_LIMITS.characters,
      secure: [...engine.mermaidAPI.defaultConfig.secure ?? [],
        'theme', 'themeCSS', 'themeVariables', 'fontFamily', 'altFontFamily', 'htmlLabels', 'dompurifyConfig'],
      dompurifyConfig: { FORBID_TAGS: [...RESOURCE_TAGS] },
      theme: 'base',
      themeVariables: mermaidTheme(readPreviewTheme(scheme)),
    });
    // Apply directives before inspecting the database so the check uses the
    // same renderer selection and config as render().
    await engine.parse(code);
    const { db } = await engine.mermaidAPI.getDiagramFromText(code);
    checkDiagramResources(db, engine.mermaidAPI.getConfig());
    if (signal.aborted) return null;
    const id = `markdown-diagram-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`;
    const scratch = document.createElement('div');
    scratch.className = styles.mermaidScratch;
    scratch.setAttribute('aria-hidden', 'true');
    document.body.append(scratch);
    try {
      const { svg } = await engine.render(id, code, scratch);
      return sanitizeMermaidSvg(svg);
    } finally {
      scratch.remove();
    }
  });
}

export function MermaidDiagram({ code }: Readonly<{ code: string }>) {
  const scheme = usePreviewScheme();
  const started = useRef(false);
  const [diagram, setDiagram] = useState<Readonly<{ markup: { __html: string } | null; notice: string | null }>>({
    markup: null, notice: 'Rendering Mermaid diagram…',
  });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      started.current = true;
      void renderDiagram(code, scheme, signal).then(
        result => {
          if (!signal.aborted && result !== null) setDiagram({ markup: { __html: result }, notice: null });
        },
        (error: unknown) => {
          if (signal.aborted) return;
          const reason = error instanceof MermaidImageError ? error.message : 'Unable to render this Mermaid diagram.';
          setDiagram(({ markup }) => ({ markup, notice: markup === null ? reason : `Showing last valid diagram. ${reason}` }));
        },
      );
    }, started.current ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [code, scheme, setDiagram]);

  return <>
    {diagram.markup !== null && <div className={styles.previewStage} data-nc-mermaid-preview
      dangerouslySetInnerHTML={diagram.markup} />}
    {diagram.notice !== null && <p className={styles.previewNotice} role="status">{diagram.notice}</p>}
  </>;
}
