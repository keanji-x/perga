/**
 * Dependencies pre-optimized before a dev or browser-test page starts; otherwise Vite discovers them
 * mid-run and reloads the page importing a test. Browser projects do not inherit the root list.
 */
export const OPTIMIZED_DEPENDENCIES = Object.freeze([
  '@codemirror/language-data',
  '@codemirror/language',
  '@codemirror/commands',
  '@codemirror/state',
  '@codemirror/view',
  'motion',
  '@base-ui/react/menu',
  '@base-ui/react/popover',
  '@base-ui/react/tooltip',
  '@base-ui/react/use-render',
  '@base-ui/react/collapsible',
  '@base-ui/react/preview-card',
  '@base-ui/react/select',
  '@base-ui/react/radio',
  '@base-ui/react/radio-group',
  '@tanstack/react-query',
  '@tanstack/react-router',
  'mdast-util-from-markdown',
  'mdast-util-gfm',
  'mdast-util-math',
  'micromark-extension-gfm',
  'micromark-extension-math',
  'decode-named-character-reference',
  'katex',
  'react',
  'react-dom',
  'react/jsx-dev-runtime',
  'zod',
] as const);
