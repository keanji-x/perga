# Cross-Track Read-Only Mounts

- **Status**: Phase 3A covers stored facts. Phase 3B adds derived values.
- **Review Tier**: L2 for the SQLite migrations, cross-Track read boundary, HTTP and MCP contracts, and live Report refresh.
- **Scope**: Enable any Track to declare read-only mounts pointing at another Track's durable `tracks.data` facts (or a `/` subpath), consume them in `compute(data, kernel, inputs, refs)`, template `views`, `perga://ref/...` inline live values, and declarative `builtin:table(from: "ref:...")`, and automatically refresh open child Reports in the browser via existing `track.updated` / `track.deleted` WebSocket events.

---

## 1. Design Principles & Non-Goals

1. **Single-Writer Track Sovereignty**: Every fact continues to belong to exactly one owning Track (`TrackActor`). No mutable `Area.shared_data` store and no `AreaActor`.
2. **Read Through SQLite**: Phase 3A mounts read durable `tracks.data` through a read-only connection. Phase 3B extends that same read path to derived values. Neither source enters an upstream `TrackActor` mailbox or wakes idle actors.
3. **Pure Weak Link (Publisher-Unaware)**:
   - `track_mounts.source_track_id` has **no foreign key constraint** (`NO RESTRICT`, `NO CASCADE`). Deleting an upstream Track is completely unaware of consumers and never blocked.
   - If the upstream Track is **closed** (not deleted), its durable snapshot remains readable (`status: "ready"`, `sourceClosed: true`).
   - If the upstream Track is **deleted**, the consumer's `/views` still succeeds and surfaces an explicit mount diagnostic (`status: "missing_track"`), allowing the Report to degrade cleanly without crashing.
   - Deleting the **consumer** Track cascades its own `track_mounts` rows (`ON DELETE CASCADE`).
4. **Explicit `trackId`**: Consumers configure each publisher directly.

---

## 2. Storage & Migration (`0038_track_mounts.sql`)

```sql
CREATE TABLE track_mounts (
    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_track_id TEXT NOT NULL,
    source_path TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (track_id, name)
);
```

- `ITrackStore` / `SqliteTrackStore`:
  - `ReadTrackMountsAsync(string trackId, CancellationToken ct)` -> `IReadOnlyList<TrackMountSpecDto>` (ordered by `name`).
  - `ReplaceTrackMountsAndEmitAsync(TrackDto track, IReadOnlyList<TrackMountSpecDto> mounts, KernelEvent evt, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null)` -> atomic transaction replacing all `track_mounts` rows for `track.Id`, updating `tracks.updated_at_ms`, and emitting `track.updated`.
  - `ReadTrackFactSnapshotsAsync(IReadOnlyList<string> sourceTrackIds, CancellationToken ct)` -> `IReadOnlyDictionary<string, TrackFactSnapshot>` via `OpenReadConnectionAsync`, filtering out system Memory Tracks (`area_id != MemoryTrackBinding.SystemAreaId`).
- Hydrate `_mounts` on `TrackActor` activation alongside Track aggregate state; persist changes and reload cleanly across restarts.

---

## 3. Contracts, Validation & Governance

### 3.1 DTOs (`src/Perga.Contracts`, `libs/Perga.PolicyVm/Contracts.cs`)
- `TrackMountInputDto` carries `Name`, `SourceTrackId`, optional `Path`, and optional `Source` (default `data`). Stored mounts and responses use `TrackMountSpecDto`, which includes the selected `Source`.
- `TrackMountResolutionDto` includes the mount specification, `Status`, source title, revisions, update time, closed state, and an optional diagnostic.
  - `Status`: `"ready"` | `"missing_track"` | `"missing_path"` | `"error"`.
- `TrackMountsResult(bool Ok, IReadOnlyList<TrackMountSpecDto> Mounts, IReadOnlyList<TrackMountResolutionDto> Resolved)`
- Extend `TemplateViewsProjection` (`libs/Perga.PolicyVm/Contracts.cs`):
  - `JsonElement? Refs = null` (object mapping ready mount names to their resolved fact JSON, with `_meta` preserved for provenance popovers)
  - `IReadOnlyList<string>? SourceTrackIds = null` (distinct direct and transitive source Track IDs)
  - `IReadOnlyList<TrackMountResolutionDto>? Mounts = null` (or non-null default `[]`)

### 3.2 Validation Rules
- Maximum **32** mounts per Track (`MaxTrackMounts = 32`).
- `Name`: unique within Track, valid single segment (`DataPath.IsValidSegment(name) && name != "_meta"`, 1–64 chars).
- `SourceTrackId`: non-empty trimmed string (1–128 chars), MUST NOT equal the consumer's own `trackId`.
- `Path`: optional (`null`/omitted mounts the entire selected source); if non-null, MUST satisfy `DataPath.TryParseReadablePath(path, out _)` (unified `/` path syntax).

### 3.3 HTTP & MCP Surfaces
- **Governance**: Setting mounts requires Lead session (MCP) or authenticated human (HTTP); rejected on closed Tracks and system Memory Tracks; read-only bound workers cannot modify mounts. Reading mounts (`mount_list` / `GET`) is read-only.
- **MCP (`KernelMcpTools.cs`)**:
  - `mount_list`: returns `{ mounts, resolved }` for the current Track.
  - `mount_set`: Lead only, `{ mounts: [{ name, sourceTrackId, path?, source? }] }` (pass `[]` to clear), returns `TrackMountsResult`.
- **HTTP (`ApiV1Endpoints.cs`)**:
  - `GET /api/v1/tracks/{trackId}/mounts` -> `TrackMountsResult`
  - `PUT /api/v1/tracks/{trackId}/mounts` (`BrowserWriteApi`, body `{ mounts }`) -> `TrackMountsResult`
- Regenerate OpenAPI & TS wire contracts with `(cd fe && npm run gen:api)` and verify `(cd fe && npm run gen:api -- --check)`.

---

## 4. Projection, PolicyVm & Report Bindings

### 4.1 Mount Resolution (`TrackActor.Views.cs`)
During `GetTemplateViewsCoreAsync`, `ReadTrackComputeAsync`, and `PersistTrackComputeCoreAsync`, stored fact mounts follow this path:
1. Fetch all distinct `SourceTrackId`s in a single `ReadTrackFactSnapshotsAsync` SQLite read query.
2. For each configured mount (ordered by `name`):
   - If target Track does not exist (deleted or nonexistent) or is a system Memory Track: `status = "missing_track"`, diagnostic `"Mounted Track '<sourceTrackId>' was not found."` (also emitted in `diagnostics` as `TemplateViewDiagnostic($"$mount:{mount.Name}", ...)`).
   - Else if `mount.Path` is set: walk `snapshot.Data` via `DataPath.TryParseReadablePath` segments (matching own object keys or non-negative integer array indices, rejecting prototype keys). If missing: `status = "missing_path"`, diagnostic `"Path '<path>' not found in mounted Track '<title>'."`.
   - Else: `status = "ready"`, include resolved value under `refs[mount.Name]`, record `SourceTitle`, `DataRev`, `UpdatedAtMs`, `SourceClosed = snapshot.ClosedAtMs is not null`.
   - Note on fact provenance when mounting a subpath (e.g. `quotes/0700.HK`): if the resolved subtree is a JSON object without its own `_meta` (or a scalar), nearest `_meta` metadata is still available via `snapshot.UpdatedAtMs` / `DataRev` on `TrackMountResolutionDto`.
3. Enforce `ResourceBudget.MaxTotalStringChars` (`1_048_576`) on serialized `refsJson`; if exceeded, mark mounts over budget as `status = "error"` with diagnostic rather than crashing `/views`.

### 4.2 PolicyVm Sandbox (`PolicyVm.Compute.cs`, `PolicyVm.V2.cs`, `PolicyVm.cs`, `templates/perga-template.d.ts`)
- Pass frozen `refsJs` (prepared with `PrepareSandboxedData` so `_meta` is non-enumerable!) as the **4th argument** to:
  - `compute(data, kernel, inputs, refs)`
  - `report.views.<name>(data, kernel, inputs, refs)`
- Existing 0/1/2/3-argument functions remain 100% compatible.
- Update `templates/perga-template.d.ts` `TemplateViewFn` signature with optional 4th `refs?: Readonly<Record<string, any>>`.

### 4.3 Report Bindings (`perga://ref/...` & `ref:...`)
- Extend `fe/core/domain/report-value-syntax.ts`, `fe/core/domain/report-value.ts`, `libs/Perga.PolicyVm/WidgetPayloadValidator.cs`, `src/Perga.Kernel/Mcp/KernelMcpReportSupport.cs`, and `docs/schemas/live-report-conformance.json` to accept `root: 'val' | 'data' | 'ref'`:
  - Inline prose/GFM link: `[NVDA现价](perga://ref/market/NVDA/last?fmt=currency:USD:2)`
  - Declarative `builtin:table`: `from: "ref:market/rows"` and `summary.<col>.from: "ref:..."`
- `resolveReportValue` when `root === 'ref'`:
  - `mountName = keys[0]`. Look up `mount = projection.mounts.find(m => m.name === mountName)`.
  - If `mount` exists and `mount.status !== 'ready'`, return `{ status: 'error', message: mount.diagnostic ?? ... }`.
  - Walk `projection.refs` by `keys`.
  - Mount provenance carries the source kind, publisher, data revision, and optional compute revision. The `LiveValue` popover also shows update time and closed status when available.

---

## 5. Frontend Live Refresh via WebSocket

- `fe/core/events/invalidation-plan.ts`:
  - Add `mountedTrackIds?(sourceTrackId: string): readonly string[]` to `InvalidationContext`.
  - In `'track.updated'` and `'track.deleted'` policies: also invalidate `eventKeys.trackViews(childId)` for every `childId` returned by `context.mountedTrackIds?.(event.data.id)` (excluding `event.data.id` itself).
- `fe/web/src/app/events/track-lookup.ts`:
  - Implement `mountedTrackIds(sourceTrackId)` by scanning cached `['track-views', childId]` entries for `views?.sourceTrackIds?.includes(sourceTrackId)`.
- Zero new WS event types; when a hub Track's `data` updates (emitting `track.updated`) or is deleted (emitting `track.deleted`), any open child Track Report refreshes immediately.

---

## Phase 3B: Read-Only Derived Value (val) Mounts

- `TrackMountSource` selects stored `data` (the default) or the published output of `compute(data, kernel, inputs, refs)` via `val`. Forward migration `0039_track_mount_source.sql` adds the source column and preserves existing mounts as `data`. Both sources accept an optional slash-separated path. Derived mount provenance includes the publisher's `computeRev`.
- A successful derived evaluation reports the latest update time across the publisher and its ready dependencies. If the evaluation fails or the publisher has no compute module, the timestamp reflects the publisher's own last update.
- Stored facts retain the batch read path. Each derived publisher uses one read-only SQLite transaction for its data, compute source, template inputs, tasks, sessions, schedules, and mount declarations. Flow facts use persisted inputs directly. The read does not load report blocks or compile template JavaScript. Publishers remain unaware of consumers, and their TrackActors stay inactive. System Memory Tracks remain excluded. Closed publishers are readable, and deleted publishers resolve as missing.
- Traversal starts at depth zero with the consumer in the visiting path. A repeated derived Track fails the affected mount with a cycle diagnostic. `MaxMountDepth = 2` permits Overview C → Portfolio B (`val`) → Hub A (`data` or a leaf `val`). Any additional hop fails the affected mount. Completed derived evaluations are memoized by `(trackId, depth)`. The resolution pass shares a cap of `MaxUpstreamComputeEvaluations = 32` and a 1,000 ms wall-clock budget for upstream derived evaluation.
- `SourceTrackIds` includes distinct direct and transitive dependencies, ordered ordinally and excluding the consumer. Publishers without compute and publishers skipped after the deadline still contribute their directly declared dependencies within the depth limit. WebSocket Track, task, schedule, and session updates refresh dependent views.

---

## 6. Verification Plan (L2)

1. **SQLite Migration & Restart (`Perga.Storage.Tests`)**:
   - Upgrade a `0038` database with stored mounts to `0039`, confirm the original rows default to `data`, and reopen with both source kinds.
   - Verify deleting `source_track_id` succeeds without blocking (Pure Weak Link); verify deleting consumer `track_id` cascades its own mounts.
2. **PolicyVm & Conformance (`Perga.PolicyVm.Tests`)**:
   - `compute(data, kernel, inputs, refs)` & `report.views` receive frozen `refs` with hidden `_meta`; `ref:` bindings validated identically in C# and TS conformance fixture.
3. **Kernel & Host Integration (`Perga.Kernel.Tests`, `Perga.Host.IntegrationTests`)**:
   - `mount_set` / `mount_list` (MCP + HTTP `GET`/`PUT /api/v1/tracks/{id}/mounts`), governance & validation guards (self-mount, >32 mounts, invalid name/path, closed Track, read-only worker denied).
   - Live snapshot projection: Hub `data_patch` updates `quotes/0700.HK/last` -> Child `GET /views` reflects updated `refs` & `computed` without touching Child `dataRev`.
   - Verify derived reads, transitive dependencies and update times, publisher actor inactivity, cycle and depth diagnostics, and the shared evaluation budgets.
   - Closed Hub stays `ready` with `sourceClosed: true`; deleted Hub returns `missing_track` diagnostic cleanly without failing Child `/views`.
   - Restart recovery: reopen same SQLite DB in fresh `PergaHostTestCluster`, verify mounted `/views` still resolves cleanly.
4. **Contract Generation & Frontend**:
   - `(cd fe && npm run gen:api && npm run gen:api -- --check)`
   - Unit tests for `perga://ref/...`, `ref:` table bindings, mount provenance, and `invalidation-plan` / `event-bridge` WS refresh on `track.updated` & `track.deleted`.
   - Real browser test in `live-value.browser.test.tsx` rendering `perga://ref/...` (ready, closed source, deleted source error diagnostic, and live update).
5. **Two Independent L2 Reviews**:
   - Review 1 (GPT-6.2-Sol): migration, persistence, weak-link failure modes, security/isolation, contracts, and tests.
   - Review 2 (Neon Lead): architecture taste, layering cleanliness, and avoiding over-engineering.
