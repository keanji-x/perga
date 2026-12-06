# Command shortcuts

`detectShortcutPlatform()` inspects the browser's platform hint, legacy platform,
or user agent and returns `'apple'` or `'other'`.

`PRESERVE_CTRL_SHORTCUTS_ATTR` marks a control or ancestor (such as an embedded
terminal) that reserves Ctrl-only shortcuts while still allowing Meta shortcuts
to reach the app-level shortcut dispatcher.

`ShortcutRecorder` is a business-agnostic key-chord capture button. While
`recording` is `true`, it listens for `keydown` in the window capture phase,
ignores IME and bare `Tab` events, cancels on `Escape` without dismissing
surrounding dialogs, and cancels on blur. For other keydown events it calls
`onCaptureEvent(event)` and stops propagation and browser defaults only when
the callback returns `true`.

The unit tests exercise platform detection and modal dialog detection.
