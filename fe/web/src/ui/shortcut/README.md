# Command shortcuts

`detectShortcutPlatform()` inspects the browser's platform hint, legacy platform,
or user agent and returns `'apple'` or `'other'`.

`PRESERVE_CTRL_SHORTCUTS_ATTR` marks a control or ancestor (such as an embedded
terminal) that reserves Ctrl-only shortcuts while still allowing Meta shortcuts
to reach the app-level shortcut dispatcher.

`RECORDING_SHORTCUT_ATTR` marks a focused recorder button while capturing a new
key chord so the app-level dispatcher yields to the recorder.

`ShortcutRecorder` wraps `Button` to capture key chords on `onKeyDown` while
`recording` is `true`, ignoring IME and bare `Tab`, canceling on `Escape`
without closing surrounding dialogs, and canceling on blur.
