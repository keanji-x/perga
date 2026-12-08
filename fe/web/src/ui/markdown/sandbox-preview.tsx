import { useEffect, useLayoutEffect, useRef } from 'react';
import { useState } from '../state/public.ts';
import { buildHtmlPreviewDocument, sanitizeSvgPreview, type PreviewTheme } from './fence-preview.ts';
import { readPreviewTheme, usePreviewScheme } from './preview-theme.ts';
import styles from './markdown.module.css';

export function HtmlPreview({ code }: Readonly<{ code: string }>) {
  const scheme = usePreviewScheme();
  const [preview, setPreview] = useState<Readonly<{ code: string; doc: string; token: string }> | null>(null);
  useLayoutEffect(() => {
    if (preview?.code === code) return;
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    setPreview({ code, token, doc: buildHtmlPreviewDocument(code, token, readPreviewTheme(scheme)) });
  }, [code, preview, scheme, setPreview]);

  if (preview?.code !== code) return null;
  return <HtmlPreviewFrame key={preview.token} doc={preview.doc} token={preview.token} scheme={scheme} />;
}

function HtmlPreviewFrame({ doc, token, scheme }: Readonly<{ doc: string; token: string; scheme: PreviewTheme['scheme'] }>) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<{ loads: number; port: MessagePort | null }>({ loads: 0, port: null });
  const [height, setHeight] = useState(140);

  useLayoutEffect(() => () => bridge.current.port?.close(), []);
  useLayoutEffect(() => {
    const theme = readPreviewTheme(scheme);
    function sendTheme() {
      bridge.current.port?.postMessage({ type: 'md-preview:theme', token, theme });
    }
    function receive(event: MessageEvent<unknown>) {
      if (bridge.current.loads > 1) return;
      const source = frameRef.current?.contentWindow;
      if (source == null || event.source !== source || typeof event.data !== 'object' || event.data === null) return;
      const { type, token: messageToken, height: reportedHeight } = event.data as Record<string, unknown>;
      if (messageToken !== token) return;
      if (type === 'md-preview:ready' && bridge.current.port === null && event.ports.length === 1) {
        // The port belongs to the initial document. The iframe's WindowProxy
        // survives self-navigation, so theme messages never go through it.
        bridge.current.port = event.ports[0];
        sendTheme();
      } else if (type === 'md-preview:resize' && bridge.current.port !== null
        && typeof reportedHeight === 'number' && Number.isFinite(reportedHeight)) {
        setHeight(Math.max(48, Math.min(960, Math.ceil(reportedHeight))));
      }
    }
    window.addEventListener('message', receive);
    sendTheme();
    return () => window.removeEventListener('message', receive);
  }, [scheme, setHeight, token]);

  return <iframe ref={frameRef} title="HTML preview" className={styles.htmlPreview} srcDoc={doc}
    style={{ blockSize: height, colorScheme: scheme }} sandbox="allow-scripts" referrerPolicy="no-referrer"
    loading="lazy" onLoad={() => {
      bridge.current.loads += 1;
      if (bridge.current.loads > 1) {
        bridge.current.port?.close();
        bridge.current.port = null;
      }
    }} />;
}

export function SvgPreview({ code }: Readonly<{ code: string }>) {
  const [image, setImage] = useState<Readonly<{ code: string; url: string | null }> | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void sanitizeSvgPreview(code).then(svg => svg === null ? null : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
      .catch(() => null)
      .then(url => { if (active) setImage({ code, url }); });
    return () => { active = false; };
  }, [code, setImage]);

  if (image?.code !== code) return null;
  return <div className={styles.previewStage}>
    {image.url === null || failedUrl === image.url
      ? <p className={styles.previewNotice} role="status">Unable to display this SVG.</p>
      : <img src={image.url} alt="SVG preview" onError={() => setFailedUrl(image.url)} />}
  </div>;
}
