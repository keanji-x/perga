import { Prose, proseClasses, type ProseDensity } from '../../../ui/prose/public.tsx';
import { MarkdownBlocks, markdownInlineText } from '../../../ui/markdown/public.tsx';
import { parse, sanitizeAstPolicy } from '../../../../../core/markdown/public.ts';
import { createElement, Fragment, memo, useMemo, type ReactNode } from 'react';
import { usePortalLightbox } from '../../../ui/lightbox/public.tsx';
import { GitHubPreviewLink, useGitHubPreviewsEnabled } from '../../../systems/github-links/public.tsx';

import type { WorkspaceFilePort } from '../../../../../core/domain/fs.ts';
import { parseReportFileLink, reportFileNavigationPath } from '../../../../../core/domain/report-file.ts';
import { barePergaIdDestination, barePergaIdReferences } from '../../../../../core/domain/report-references.ts';
import { useState } from '../../../ui/state/public.ts';
import styles from './reply.module.css';

/** Bound by the app to the conversation's own Track. The server resolves file paths. */
export type ReplyLinkRenderer = (props: Readonly<{ href: string; children: ReactNode }>) => ReactNode;

export type ReplyImageFiles = Readonly<{
  root: string;
  files: Pick<WorkspaceFilePort, 'rawUrl'>;
}>;

function ReplyImage({ src, alt, inLink, imageFiles }: {
  src: string; alt: string; inLink: boolean; imageFiles: ReplyImageFiles | null;
}) {
  const [failed, setFailed] = useState(false);
  // Preserve network images; local destinations must go through the Track-scoped port.
  const remote = /^(https?:\/\/|\/\/)/i.test(src);
  const target = remote ? null : parseReportFileLink(src);
  const path = target === null || imageFiles === null ? null
    : reportFileNavigationPath(imageFiles.root, target.path);
  const url = remote ? src : path === null ? null : imageFiles?.files.rawUrl(path) ?? null;
  const media = useMemo(() => (url === null || failed || inLink ? [] : [{ src: url, alt }]), [alt, failed, inLink, url]);
  const lightbox = usePortalLightbox(media);
  if (url === null || failed) {
    return <span className={styles.unavailable}>Image unavailable: {alt || src}</span>;
  }
  const image = <img className={styles.image} src={url} alt={alt} loading="lazy"
    onError={() => { setFailed(true); lightbox.close(); }} />;
  if (inLink) return image;
  return (
    <>
      <button
        type="button"
        className={styles.imageButton}
        aria-haspopup="dialog"
        aria-label={alt === '' ? 'Open Thumbnail' : undefined}
        onClick={event => lightbox.open(0, event.currentTarget)}
      >
        {image}
      </button>
      {lightbox.portal}
    </>
  );
}

/** Stored and streamed replies share one renderer and Track-scoped capabilities. */
export const Reply = memo(function Reply({ text, density = 'compact', imageFiles, renderLink }: { text: string; density?: ProseDensity; imageFiles: ReplyImageFiles | null; renderLink?: ReplyLinkRenderer }) {
  const previewsEnabled = useGitHubPreviewsEnabled();
  const result = useMemo(() => parse(text), [text]);
  if (result.status === 'failed') return <Prose density={density}><pre className={proseClasses.raw}>{text}</pre></Prose>;
  const ast = sanitizeAstPolicy(result.value, { rawHtml: 'literal' });
  const headingIds = new Map<number, string>();
  const counts = new Map<string, number>();
  for (const block of ast.children) {
    if (block.type !== 'heading') continue;
    const slug = markdownInlineText(block.children, '').trim().toLowerCase().replace(/['"]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    headingIds.set(block.position.start.offset, count === 0 ? slug : `${slug}-${count}`);
  }
  return <Prose density={density}><MarkdownBlocks blocks={ast.children} presentation={{
    classes: proseClasses,
    copyTables: true,
    heading: (depth, offset, children) => createElement(`h${Math.min(depth + 2, 6)}`, {
      id: headingIds.get(offset),
      className: depth === 1 ? proseClasses.chapter : depth === 2 ? proseClasses.section : proseClasses.minor,
    }, children),
    text: (value, inLink) => {
      if (inLink || renderLink === undefined) return value;
      const parts = barePergaIdReferences(value);
      if (parts.length === 1 && parts[0]?.destination === null) return value;
      return parts.map(({ text, destination }, index) => (
        destination === null ? text
          : <Fragment key={index}>{renderLink({ href: destination, children: text })}</Fragment>
      ));
    },
    inlineCode: (value, inLink, body) => {
      const destination = inLink ? null : barePergaIdDestination(value);
      return destination === null || renderLink === undefined ? body : renderLink({ href: destination, children: body });
    },
    link: (href, _label, children) => {
      // Browsers ignore control characters within a scheme. Never turn unsafe destinations into links.
      const normalized = Array.from(href).filter(char => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127).join('').trim();
      if (normalized === '' || /^(?:javascript|vbscript|data):/i.test(normalized)) return children;
      if (renderLink !== undefined) return renderLink({ href: normalized, children });
      if (previewsEnabled) return <GitHubPreviewLink href={normalized}>{children}</GitHubPreviewLink>;
      const external = normalized.startsWith('https://') || normalized.startsWith('http://');
      return <a className={styles.link} href={normalized} {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{children}</a>;
    },
    image: (src, alt, inLink) => <ReplyImage key={src} src={src} alt={alt} inLink={inLink} imageFiles={imageFiles} />,
  }} /></Prose>;
});
