# Activity indicator

This domain-free primitive renders an accent dot for unread, amber for attention
and red for failure. `quiet` renders nothing. The marker is decorative and
cannot receive focus or handle input.

Only `state="working"` sets `data-nc-working-kind`. Its optional `workingKind`
selects one ink-blue SVG in the existing status slot.

| Kind | Motion | Reduced motion |
| --- | --- | --- |
| `agent` (default) | 11px open 270° arc, one turn every 1.2s | static arc |
| `flow` | 14×11px horizontal dots, opacity wave every 1.4s with 0.22s offsets | static steps at 30%, 62%, 100% |
| `watch` | 10px hollow ring, opacity from 34% to 92% every 3s | static ring at 62% |

These decorative loops never move the layout. Reduced motion disables the
animations entirely. A caller may pair a watch marker with quiet list text.

`LoadingIndicator` is a separate decorative control glyph. The caller supplies
the accessible busy state and keeps the glyph mounted. `active` runs or pauses
a reduced-motion-aware ring; visibility belongs to the control. It
inherits the control's colour and does not declare a domain activity state.

The owning feature decides state precedence and supplies an accessible name or
description on its control. The marker itself is decorative.

`spoken` is the exception, for a surface where no owning control names the
fact: a card or task row (its status word says which phase this is), a
terminal card head (its words say how the connection stands). Pass the
feature's own vocabulary — `activityLabelOf(state, workingKind)` from
`core/domain/activity.ts`, which this primitive may not import — and it is
rendered visually hidden right after the marker; `data-nc-activity` stays on
the visual marker only. Do not pass it where a row's name or description
already carries the fact (rail rows, Today rows, the phone's Track list rows,
conversation rows) or where one spoken fact per region is already said
elsewhere (the conversation thread's marks).
