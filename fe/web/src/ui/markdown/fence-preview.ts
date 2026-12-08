import { MARKDOWN_CODE_HIGHLIGHT_LIMITS } from '../code/language.ts';

export type FenceView = 'preview' | 'source';
type FenceKind = 'mermaid' | 'html' | 'svg';

export function classifyFence(language: string | undefined, meta: string | undefined, code: string):
  Readonly<{ kind: FenceKind; defaultView: FenceView }> | null {
  if (code.length > MARKDOWN_CODE_HIGHLIGHT_LIMITS.characters) return null;
  const name = language?.toLowerCase();
  if (name === 'mermaid') return { kind: name, defaultView: 'preview' };
  if (name === 'html-preview' || name === 'svg-preview') {
    return { kind: name === 'html-preview' ? 'html' : 'svg', defaultView: 'preview' };
  }
  if (name === 'html' || name === 'svg') {
    return { kind: name, defaultView: /(?:^|\s)preview(?:\s|$)/i.test(meta ?? '') ? 'preview' : 'source' };
  }
  return null;
}

export type PreviewTheme = Readonly<{
  scheme: 'light' | 'dark';
  tokens: Readonly<Record<string, string>>;
}>;

// This policy blocks network subresources in srcdoc. Same-frame navigation remains
// possible within the iframe sandbox because browsers have no navigate-to directive.
const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
  + "img-src data: blob:; font-src data:; media-src data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";

function skipWhitespace(source: string, index: number): number {
  while (/\s/.test(source.charAt(index))) index += 1;
  return index;
}

function skipMarkupProlog(source: string, allowXmlPi: boolean): number {
  let index = skipWhitespace(source, 0);
  while (index < source.length) {
    let end: number;
    if (source.startsWith('<!--', index)) {
      end = source.indexOf('-->', index + 4);
      if (end === -1) return source.length;
      index = end + 3;
    } else if (allowXmlPi && source.startsWith('<?', index)) {
      end = source.indexOf('?>', index + 2);
      if (end === -1) return source.length;
      index = end + 2;
    } else {
      break;
    }
    index = skipWhitespace(source, index);
  }
  return index;
}

function isHtmlDocument(html: string): boolean {
  const start = skipMarkupProlog(html, false);
  const isHtml = (index: number, tag: string) =>
    html.slice(index, index + tag.length).toLowerCase() === tag && /[\s>]/.test(html.charAt(index + tag.length));
  const doctypeEnd = start + '<!doctype'.length;
  return isHtml(start, '<html') ||
    (html.slice(start, doctypeEnd).toLowerCase() === '<!doctype' &&
      /\s/.test(html.charAt(doctypeEnd)) && isHtml(skipWhitespace(html, doctypeEnd), 'html'));
}

export function buildHtmlPreviewDocument(html: string, token: string, theme: PreviewTheme): string {
  const properties = Object.entries(theme.tokens);
  const declarations = properties.map(([key, value]) => `${key}: ${value.replaceAll('<', '\\3c ')};`).join(' ');
  const fragmentStyle = isHtmlDocument(html) ? '' : 'body { margin: 0; color: var(--text); font-family: var(--font-sans); }';
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">
<style>:root { color-scheme: ${theme.scheme}; ${declarations} }
html, body { background: transparent; }
${fragmentStyle}</style>
<script>
(() => {
  const root = document.documentElement;
  const themeStyle = document.currentScript.previousElementSibling.sheet.cssRules[0].style;
  const token = ${JSON.stringify(token).replaceAll('<', '\\u003c')};
  const properties = ${JSON.stringify(properties.map(([name]) => name)).replaceAll('<', '\\u003c')};
  function resize() {
    const body = document.body;
    if (!body) return;
    const bottomMargin = parseFloat(getComputedStyle(body).marginBottom) || 0;
    const bodyBottom = body.getBoundingClientRect().top + scrollY + Math.max(body.offsetHeight, body.scrollHeight);
    parent.postMessage({ type: 'md-preview:resize', token, height: bodyBottom + bottomMargin }, '*');
  }
  const observer = new ResizeObserver(resize);
  observer.observe(root);
  document.addEventListener('DOMContentLoaded', () => {
    if (document.body) observer.observe(document.body);
    resize();
  });
  window.addEventListener('load', resize);
  const channel = new MessageChannel();
  channel.port1.onmessage = ({ data }) => {
    if (data?.type !== 'md-preview:theme' || data.token !== token) return;
    const theme = data.theme;
    themeStyle.colorScheme = theme.scheme;
    for (const name of properties) themeStyle.setProperty(name, theme.tokens[name]);
    resize();
  };
  parent.postMessage({ type: 'md-preview:ready', token }, '*', [channel.port2]);
})();
</script>
${html}`;
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export function normalizeSvgNamespace(svg: string): string {
  const start = skipMarkupProlog(svg, true);
  const nameEnd = start + '<svg'.length;
  if (!svg.startsWith('<svg', start) || !/[\s/>]/.test(svg.charAt(nameEnd))) return svg;

  let quote = '';
  for (let index = nameEnd; index < svg.length; index += 1) {
    const char = svg.charAt(index);
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '<') {
      return svg;
    } else if (char === '>') {
      return `${svg.slice(0, nameEnd)} xmlns="${SVG_NAMESPACE}"${svg.slice(nameEnd)}`;
    } else if (/\s/.test(char)) {
      const attribute = skipWhitespace(svg, index);
      index = attribute - 1;
      if (svg.startsWith('xmlns', attribute)
        && svg.charAt(skipWhitespace(svg, attribute + 'xmlns'.length)) === '=') return svg;
    }
  }
  return svg;
}

export function hasExternalCssReference(css: string): boolean {
  // Escapes can disguise CSS keywords. Image functions can also take string URLs.
  return css.includes('\\') || /@import\b|\b(?:image|image-set)\(/i.test(css)
    || /url\((?![\t\n\f\r ]*['"]?#)/i.test(css);
}

export function stripExternalSvgResources(root: Element): void {
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (element.localName === 'style' && hasExternalCssReference(element.textContent ?? '')) {
      element.remove();
      continue;
    }
    for (const attr of [...element.attributes]) {
      if (attr.name === 'href' || attr.name === 'xlink:href') {
        if (!attr.value.trim().startsWith('#')) element.removeAttributeNode(attr);
      } else if ((attr.name === 'style' || /url\(|\\/i.test(attr.value)) && hasExternalCssReference(attr.value)) {
        element.removeAttributeNode(attr);
      }
    }
    if (element.localName === 'use' && !element.hasAttribute('href') && !element.hasAttribute('xlink:href')) {
      element.remove();
    }
  }
}

export async function sanitizeSvgPreview(svg: string): Promise<string | null> {
  const { default: purify } = await import('dompurify');
  const root = purify.sanitize(normalizeSvgNamespace(svg), {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['use'],
    FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
    RETURN_DOM: true,
  })?.firstElementChild;
  if (root?.localName !== 'svg' || root.namespaceURI !== SVG_NAMESPACE) return null;

  stripExternalSvgResources(root);
  // Serialize the real SVG namespace even when the source declares another one.
  root.removeAttribute('xmlns');
  return new XMLSerializer().serializeToString(root);
}
