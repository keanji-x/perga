import { useSyncExternalStore } from 'react';
import type { PreviewTheme } from './fence-preview.ts';

const DARK_PREFERENCE = '(prefers-color-scheme: dark)';
const THEME_PROPERTIES = Object.freeze([
  '--bg', '--paper', '--text', '--text-2', '--text-3', '--hairline', '--accent', '--font-sans', '--font-mono',
]);

function readScheme(): PreviewTheme['scheme'] {
  const theme = document.documentElement.dataset.theme;
  if (theme === 'light' || theme === 'dark') return theme;
  return window.matchMedia(DARK_PREFERENCE).matches ? 'dark' : 'light';
}

function subscribeTheme(change: () => void) {
  const observer = new MutationObserver(change);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  const media = window.matchMedia(DARK_PREFERENCE);
  media.addEventListener('change', change);
  return () => {
    observer.disconnect();
    media.removeEventListener('change', change);
  };
}

export function usePreviewScheme() {
  return useSyncExternalStore(subscribeTheme, readScheme, () => 'light' as const);
}

export function readPreviewTheme(scheme: PreviewTheme['scheme']): PreviewTheme {
  const root = document.documentElement;
  // The palette also applies to elements with data-theme. Resolve system-dark
  // tokens locally when the application hasn't set a theme on the root yet.
  const sample = scheme === 'dark' && root.dataset.theme !== 'dark' ? document.createElement('span') : null;
  if (sample !== null) {
    sample.dataset.theme = scheme;
    sample.hidden = true;
    root.append(sample);
  }
  try {
    const computed = getComputedStyle(sample ?? root);
    return { scheme, tokens: Object.fromEntries(THEME_PROPERTIES.map(name => [name, computed.getPropertyValue(name).trim()])) };
  } finally {
    sample?.remove();
  }
}
