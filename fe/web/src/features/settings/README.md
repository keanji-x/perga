# Settings

`navigation.tsx` owns the frozen `SETTINGS_SECTIONS` registry used by the desktop
sidebar, mobile category list and header, and detail pane headings and
ledes. Top-level panes pass their category ID to `SettingsPane`. The app shell
owns navigation and the dialog lifetime. Compact mode uses the mobile header
and keeps the detail panes mounted across viewport changes.

To add a browser-local preference, declare a frozen field and bind its value
and change handler with `bindSettingField`. `SettingFieldsList` renders the
descriptors with the shared list and row layout. Appearance declares the Theme
options once and renders them through `ui/segmented-control`. `app/theme` owns
persistence, and the app shell supplies the binding. About displays build and
runtime details with `MetadataList` and copies them as plain text.
Planners and About show status labels with `StatusDot`.

## Release updates

About checks GitHub only when the reader asks. While checking, starting, or
running an upgrade, it displays a working spinner and active phase copy (from
`GET /api/v1/system/info` upgrade progress). It renders release notes as
sanitized Markdown with safe external links and shows restart impact. When
in-app updates are unavailable, About links to GitHub. A possible terminal
disconnect requires inline confirmation, including a Host restart with
OverlayFS. A refused start offers Try again. If the answer was lost, Check
status reads system info without submitting another update. A matching receipt
from system info also resolves the queued state after a missed socket event.
When a web update is ready, About
offers an inline Refresh action. The app shell handles requests and reconciles
the queued job with its upgrade receipt. A failed recheck keeps the previous
answer visible.

## Planner defaults and providers

Planners renders the `planners` fields from `GET /api/v1/settings` above the
provider checks. The Host-backed registry supplies these field definitions.
[Settings TOML design](../../../../../docs/design/settings-toml.md)

`SettingFieldsList` renders `SegmentedControl` and `Selector` from the schema.
If the current TOML value falls outside the preset list, the control adds it
with the schema unit and sends its original value type when selected.

The app owns the snapshot and sends one field per change with the displayed
revision. A successful PATCH replaces the cached snapshot. A conflict refreshes
the defaults and asks the user to choose again. Load and save errors appear in
Defaults, independently of the provider checks.

The app shell joins shared availability and managed capabilities by provider
identity, preserving availability order. Availability supplies each provider's
status, reason, authentication notice and timestamp. Pending reads show
Checking. A missing capability produces a load error with Retry. Authentication
notices take precedence over readiness copy.

Recheck refreshes availability and the model catalogs. A failed Recheck keeps
the previous answer visible. The header timestamp is the oldest check in the
displayed list. The app owns query lifetime and recovery capabilities.

Contracts are exercised in the Settings unit and browser tests and the app
shell's overlay and planner tests.
