# RetainedPortal

Provides one stable, layout-neutral DOM host for React children that move
between mount slots. It has no accessible role or name. The slot owner supplies
the destination and owns its visibility, semantics, and dismissal.

- Pass the destination element from a ref, or null while no slot is available.
  Children first mount after the host attaches. Once mounted, they keep their
  DOM and React identity across a temporary gap between slots.
- `active` controls focus retention. A move restores focus and any DOM selection
  held inside the host. A logical close or `preserveFocus` set to false discards
  pending focus. The caller can yield to a companion's explicit focus request
  with `preserveFocus`.
- `mounted` defaults to `active`. Keep it true during a visual exit to retain the
  last children while focus retention has already ended. Pass the last open
  children during that exit.
- Desktop moves restore once the host is attached and the saved element is
  available. The primitive waits for a dialog being left to close and for a
  dialog being entered to open. The destination owner drives both native
  lifecycles.
- The host uses `display: contents`. The destination owns sizing, hit testing,
  and any animation. Descendants can use `subscribeRetainedPortalMove()` to
  react when the portal moves to a different mount slot without polling layout.
