export const PRESERVE_CTRL_SHORTCUTS_ATTR = 'data-nc-preserve-ctrl-shortcuts';
export const RECORDING_SHORTCUT_ATTR = 'data-nc-shortcut-recording';

export { ShortcutRecorder, type ShortcutRecorderProps } from './recorder.tsx';

export function detectShortcutPlatform(): 'apple' | 'other' {
  const platform = typeof navigator === 'undefined' ? '' :
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
      ?? navigator.platform ?? navigator.userAgent;
  return /mac|iphone|ipad|ipod/i.test(platform) ? 'apple' : 'other';
}
