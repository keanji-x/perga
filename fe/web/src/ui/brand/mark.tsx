import { useMemo } from 'react';

import canonicalMarkSvg from './perga-mark.svg?raw';
import styles from './mark.module.css';

interface ParsedBrandMark {
  readonly viewBox: string;
  readonly paths: readonly string[];
}

function parseBrandMarkSvg(raw: string): ParsedBrandMark {
  const viewBox = /\bviewBox="([^"]+)"/.exec(raw)?.[1];
  const paths = [...raw.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map((match) => match[1]);
  if (viewBox === undefined || paths.length === 0) {
    throw new Error('Perga brand mark SVG must define a viewBox and at least one path.');
  }
  return { viewBox, paths };
}

/** Static theme-owned brand mark rendered in currentColor. */
export function BrandMark({ className = '' }: Readonly<{ className?: string }>) {
  const { viewBox, paths } = useMemo(() => parseBrandMarkSvg(canonicalMarkSvg), []);
  return (
    <svg
      className={`${styles.mark} ${className}`}
      viewBox={viewBox}
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      data-nc-brand-mark="default"
    >
      {paths.map((d, index) => <path key={index} d={d} />)}
    </svg>
  );
}
