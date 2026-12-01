# Dialog

## Visual contract

`Dialog` owns overlay, panel, header and body chrome so every modal uses one stacking and dismissal policy. A pushed child view uses the wide variant by default and may request `wide: 'medium'` for a centered medium panel. `ConfirmDialog` composes the same panel and exposes only a danger/primary action variant so confirmation call sites cannot fork the modal mechanics.

`placement="top"` anchors the panel at 12% of the viewport height and skips lift so a picker with changing results keeps its input in place. `flush` removes panel padding for a base view that supplies its own edge-to-edge chrome.

## Accessibility contract

The frame owns `role="dialog"`, `aria-modal` and an accessible name from its title. The frame hosts floating controls outside the animated panel so they stay within the modal's accessibility boundary and can extend past the panel. Initial focus resolves explicit ref → first visible focusable → frame, and Tab is trapped. Open floating controls manage their own focus. Each document keeps a stack of open dialogs. Only the top dialog is interactive and exposed to assistive technology. Closing it reactivates the underlying dialog before restoring focus. Closing a lower dialog leaves the top dialog and scroll lock active. The last close restores the original background attributes and body overflow.

Child views form a LIFO stack. `pushView` returns an idempotent ownership disposer so one field cannot pop another field's view. Escape pops the top child before closing its dialog. The portal keeps modal stacking under the app's control. Focusable controls are queried when needed, and a child view requires explicit dismissal.

## Test contract

Consumers locate it by dialog role and accessible name. DOM contract tests assert the rendered ARIA surface, retained child content, dynamic focus trapping, exact inert restoration, detached-trigger handling, nested Escape ownership, stack disposal, and the load-bearing inert-before-restore cleanup order so implementation-preserving refactors remain free.

## Motion and source contract

`origin` is required on Dialog and ConfirmDialog: `DialogOrigin` excludes paired edges from Motion's `LiftOrigin`. Callers declare a stable unpressed anchor ref with an explicit center fallback, or an explicit surface center for navigation/system intents without a public source. Confirm forwards it unchanged. The declaration's kind/ref locks for one open presentation; initial focus is independent. Motion alone tracks coordinates and freezes detached, hidden or replaced sources; a first unavailable source stays centered for that cycle.

An unanimated CSS Module frame owns final width and height, while its single paint panel uses `useSurfacePresence` lift. Layout/viewport changes rebase through the existing Motion owner; child push/pop keeps the same mounted panel and does not acquire a second entrance. `present=open`: closing cancels effects and unmounts immediately, with no business or resource wait.

Escape uses public Layer dismissal/depth, including IME and nested native layers. The legacy escape marker remains a lazy interoperability fence. Body inert cleanup still precedes focus restoration. Global registered chrome uses existing style tokens; the new local frame requires no manifest entry or caller registry. Ordinary callers edit only their intent/callback and tests, and incur one local stable box/ref, without idle timers.

`purpose` is required: `info` permits backdrop dismissal; `form` protects drafts
from backdrop clicks. Escape and Close remain explicit dismissal in both modes.
Pushed child views always block backdrop dismissal. `ConfirmDialog` declares
`info`: dismissing a confirmation cancels safely. Every new caller selects its
purpose; TypeScript enforces this without a separate caller registry.
