# Track view state

The router owns a tab-local snapshot per Track. A plain selection of another
Track resumes its report and desktop-panel scroll offsets, its terminal, file,
or mobile-panel destination, and its Progress disclosure. Progress starts folded
and remembers expansion per Track. `UiPreferencesProvider` owns conversation
selection, including explicit close and reload behavior. Leaving a Track unmounts
its terminal panes and releases its file watches. Sign-out and reload discard the
tab-local snapshots.

Navigation owns the URL and the `ncResumeTrackView` history intent. A plain
cross-Track selection sets that intent and copies the destination's saved search
fields. `?card=` carries the terminal ID for desktop deep links. The new
navigation supplies its own `from` and history markers. An explicit terminal or
report block target takes priority. Closing a resumed file replaces the current
entry in the destination Track.

The keyed Track body renders matching detail and actions immediately. Report
positions restore in layout after admitted complete report content commits; pending
geometry is not saved. Reader wheel/touch/scroll keys or a reading gesture suppress
deferred automatic restoration; header actions do not. Panel readiness is independent,
so panel scroll can restore on the initial layout. Scroll listeners are disposed
with the body. `ConversationProvider` owns conversation content, failed-send
recovery and draft identity.

Acceptance is covered through production entry points:

- `track-conversation.test.tsx`: open drawer survives A → B → A, without leaking
  into B; explicit close survives the same trip.
- `track-view-navigation.test.tsx`: mobile-panel and file destinations resume.
  Resumed files close within their Track. Explicit terminal and anchor targets
  take precedence over resume.
- `track-view-state.browser.test.tsx`: real router, shell and report
  retain report offsets and Progress disclosure through sidebar navigation.
  Changing the destination within a Track preserves the reader's scroll position
  after the report anchor has been served.
- The report scroll test failed when the restored vertical offset was set to
  zero and passed after the original code was restored.

The provider's architecture exception is scoped to `track-view-state.tsx` and
covered by positive and sibling-negative fixtures.

## Report preparation

The signed-in router scope also owns a report preparation cache. Weak maps bind
each report document DTO to its source and each source to its prepared model.
Replacing the report document gives preparation a new input. The cache holds
derived syntax, outline and reference data and is released on sign-out.

TrackRouteBody composes generic UI admission and systems preparation leases through
the report typed adapter. Production injects per-job native Worker execution of
the canonical algorithm. Completed results bind to the exact input; changing or
leaving a source aborts the active job. ReportDocument receives that cloned model
and its own report identity atomically. Standalone renderers retain the canonical
synchronous contract. File admission and live authority remain current inputs.

Only an actually committed same-visit report can remain visible during replacement.
Its series revision, previews and task declarations remain coherent until swap.
New-source receipts wait for current complete content; unchanged-source overlay
updates retain existing behavior. Empty success commits through the same boundary.
Hash changes plus an explicit report-anchor activation token is served once after current content; an
ordinary report refresh does not replay a served anchor. Today uses this same path.
