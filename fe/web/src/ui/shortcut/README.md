# Command shortcuts

`platformShortcutLabel(key)` formats a display label using the browser's
platform hint, legacy platform, or user agent. It uses `⌘` for Apple platforms
and `Ctrl+` elsewhere. The caller supplies the display key.

`useCommandShortcut(key, open, options?)` takes a lowercase key and an optional
callback that receives the original `KeyboardEvent` and can inspect `event.repeat`.
It listens for `keydown` in the window capture phase while the callback is
defined. A matching event needs Ctrl or Meta. The hook leaves Alt and IME input
to the focused control. Shift is excluded by default. With `allowShift: true`,
the resulting key still needs to match the supplied key. Callers own the
control's accessible name, `aria-keyshortcuts`, and any focus changes.

A control can reserve Ctrl-only shortcuts by setting
`PRESERVE_CTRL_SHORTCUTS_ATTR` on itself or an ancestor of its focused element.
Meta shortcuts still reach the hook. The callback runs with zero visible modal
dialogs, or with one when `allowOverSingleModal` is enabled. Eligible chords
prevent the browser default even when a modal blocks invocation. Set
`overrideBrowserShortcut: false` to keep the browser default when invocation
is blocked.

The unit tests exercise label selection, key matching, capture and cleanup,
the focus opt-out, event delivery, and modal gating.
