# Command shortcuts

`platformShortcutLabel(key)` formats a display label using the browser's
platform hint, legacy platform, or user agent. It uses `⌘` for Apple platforms
and `Ctrl+` elsewhere. The caller supplies the display key.

`useCommandShortcut(key, open, options?)` takes a lowercase key and an optional
callback. It listens for `keydown` in the window capture phase while the callback
is defined. A matching event needs Ctrl or Meta and leaves Shift, Alt, and IME
input to the focused control. Callers own the control's accessible name,
`aria-keyshortcuts`, and any focus changes made by the callback.

A control can reserve Ctrl-only shortcuts by setting
`PRESERVE_CTRL_SHORTCUTS_ATTR` on itself or an ancestor of its focused element.
Meta shortcuts still reach the hook. For eligible chords the hook prevents the
default browser action before checking for visible modal dialogs. The callback
runs with zero modals, or with one when `allowOverSingleModal` is enabled.

The unit tests exercise label selection, key matching, capture and cleanup,
the focus opt-out, and modal gating.
