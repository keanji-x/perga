# Live Report Variables, Compute Functions, and Declarative Bindings

- **Status**: Proposed for implementation
- **Review Tier**: L2 (forward SQLite migration, Track/Flow/Widget/Views contracts, MCP & HTTP endpoints, frontend Report rendering)
- **Scope**: Enable any Track (with or without a Template) to ingest live structured facts from Flow commands at zero LLM token cost, derive values with a plain ES2022 JS `compute(data)` function in the existing Jint sandbox, and render live values in Report widgets, prose, and native GFM tables.

## 1. Problem and Design Principles

Users want live data in Reports (for example: a background script fetching stock prices, fixed share counts stored in the Track, and derived totals/weights/PnL updating automatically without waking an LLM).

Rather than embedding formula DSLs into each widget, adding custom `{{...}}` Markdown syntax, or introducing a new Host-managed file entity, we keep the model minimal and strictly unidirectional:

```
Flow cmd (stdout JSON, 256 KB cap) ──▶ tracks.data (Facts)
                                             │
                                             ├──▶ compute(data) in Jint (Pure values)
                                             │         │
                                             ▼         ▼
                                     GET /api/v1/tracks/{id}/views
                                             │
                                             ▼
                            Report: builtin:table (declarative from)
                                  + Markdown [label](perga://val|data/...)
```

**Core invariants**:
1. **No new Host-managed entity**: Track `compute` is a small ES2022 JS function snapshot stored on `tracks` (`compute_source`, `compute_rev`), updated via `compute_set({ code | clear })`. No bidirectional Host file sync state machine and no Kernel-side workspace file reader (agents that version `compute.js` in the workspace simply read it with their own file tools and pass `code`).
2. **No custom formula DSL or parser**: Derived logic is plain ES2022 JS evaluated in the existing `PolicyVm` Jint 4.2.2 sandbox (`16 MB` memory, `200 ms` timeout, `10,000` statements, `64` recursion depth).
3. **Facts stay separate from derivations**: `tracks.data` stores raw facts only; `compute(data)` runs at projection time so any edit to `data` (via Flow, `data_patch`, or HTTP `PATCH /data`) stays immediately consistent across the entire Report without stale materialized values or Flow task noise.
4. **No Markdown parser intrusion**: Inline live values reuse standard CommonMark links `[label](perga://val/<path>?...)` and `[label](perga://data/<path>?...)` routed through the existing `Destination` pipeline in `fe/web/src/features/report/document/content.tsx`.
5. **Single formatting authority**: `fe/core/domain/report-value.ts` owns URI parsing, safe path lookup, `Intl.NumberFormat`-based formatting, and declarative `builtin:table` projection. Backend `PolicyVm` owns computation; backend `WidgetPayloadValidator` owns structural validation.

---

## 2. Architecture & Contract Changes

### 2.1 Schema-less Track `data` & Safe `_policyGeneration` Rotation

- `TrackActor.PatchTemplateDataAsync` (`src/Perga.Kernel/Actors/TrackActor.Views.cs`):
  - Remove the `_policy is null` rejection.
  - When `_policy is not null`: keep existing `ValidateAndPatchData` (template schema + defaults + `before` policy hooks).
  - When `_policy is null`: merge via a new `IPolicyVm.PatchSchemalessData(currentData, patch, nowIso, source)` backed by `TemplateDataValidator.MergeAndStamp` (retaining `$upsert`/`$delete`, `_meta.updatedAt/source`, `ResourceBudget` size/depth limits, and idempotent no-op detection when unchanged).
  - **Fix `_policyGeneration` invalidation storm**: Only rotate `_policyGeneration` after a `data` write when `_policy is not null && _policy.Manifest.HasBefore` (expose `bool HasBefore = false` on `CompiledTemplateManifest`, set true when `before` is defined or `setup` may return one). Scheduled/background `data` writes on template-less Tracks or templates without `before` hooks must NOT invalidate in-flight authorized turns or pending approvals.
  - Preserve existing guards: closed Tracks rejected, read-only bound worker sessions denied, `expectedDataRev` conflict checked.
- `TemplateDataMerger` (`libs/Perga.PolicyVm/TemplateDataMerger.cs`):
  - Add explicit **path-targeted `replace` support** (e.g., replacing a target nested path while preserving sibling keys, removing stale keys under the replaced path, stamping `_meta`, and keeping idempotent `CanonicalJsonWithoutMeta` unchanged detection).
  - Both modes create missing intermediate objects and reject existing non-object ancestors. The Flow run settles as `attention` and preserves the stored facts and revision.
- `KernelMcpTools`: update `data_patch` description to reflect availability on any Track.

### 2.2 Flow `run.cmd` Declarative Output Routing (`into`)

Extend `do` on `kind: "run"` with `cmd` (rejected on prompt runs, `wake`, `watch`, `track`):

```json
{
  "id": "fetch-quotes",
  "when": { "cron": "*/5 * * * *" },
  "do": {
    "kind": "run",
    "cmd": "python scripts/fetch_prices.py",
    "into": { "path": "quotes", "mode": "merge" }
  }
}
```

- **DTO (`src/Perga.Contracts/FlowContracts.cs`)**:
  - `public sealed record FlowDataIntoSpecDto(string? Path = null, string Mode = "merge");`
  - Add `[JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] FlowDataIntoSpecDto? Into = null` to `FlowDoSpecDto` (and project `Into` in `FlowNodeProjectionDto` if useful for UI/inspection).
  - Update `TrackFlowParser`, `TrackFlowSerializer`, `TrackFlowValidator`, `TrackFlowReconciler`, `TrackFlowProjector`, and `docs/schemas/flow.v1.schema.json`.
  - Validation rules:
    - `into` is only valid when `do.kind == "run"` and `do.cmd` is non-empty.
    - `mode` must be `"merge"` (default) or `"replace"`.
    - `path` (optional): if provided, dot-separated segments where each segment matches `^[A-Za-z0-9_-]{1,64}$` and is not `__proto__`, `prototype`, `constructor`, or `_meta`.
    - When `path` is null/omitted and `mode == "replace"`, reject at validation time (replacing root `tracks.data` wholesale risks wiping unrelated namespaces; require explicit `path` for `"replace"`).
- **Clean Stdout JSON Capture (Zero SSH Transport Coupling in Phase 1)**:
  - Keep `IShellCommandRunner`, `ProcessShellCommandRunner`, and `SshShellCommandRunner` untouched — **no `$PERGA_OUTPUT_FILE` or SSH stdout sentinel framing in Phase 1**.
  - When a Flow command task has `into`, pass `OutputTailChars = 262_144` (256 KB) on `ShellCommandRequest` (scripts print JSON to `stdout` and any logs/warnings to `stderr`; identical on local and SSH).
- **Fail-Closed Settlement (`src/Perga.Kernel/Actors/TrackTasks.cs`)**:
  - Store truncated `stdout`/`stderr` (at `TaskOutputTailChars = 4096`) in the persisted task result payload so large JSON responses do not bloat the `tasks` table.
  - Only when `ExitCode == 0 && !TimedOut`:
    - If `StdoutTruncated` is true, or `Stdout` is empty/invalid JSON: do **not** touch `tracks.data`; settle Flow task with `outcome: FlowOutcome.Attention` and diagnostic summary.
    - Build target patch:
      - If `path` is null: parsed JSON must be a JSON object, applied directly as `merge` patch.
      - If `path` is set and `mode == "merge"`: nest parsed JSON under `path` segments and merge via `PatchTemplateDataAsync(..., source: $"flow:{task.TaskKey}")`.
      - If `path` is set and `mode == "replace"`: apply via `TemplateDataMerger` path-replace semantics (removing stale keys under `path` while preserving sibling keys, stamping `_meta`, and still running template schema validation when a template is active).
    - If patch validation/merge fails (e.g., template schema error or resource budget exceeded): do **not** mutate `tracks.data`; settle Flow task with `outcome: FlowOutcome.Attention` and validation error summary.
    - On success: the data write and Flow task settlement share a SQLite transaction. Changed facts advance `dataRev` and emit `track.updated`. The Flow outcome is `FlowOutcome.Ok`.
  - When `ExitCode != 0 || TimedOut`: never mutate `tracks.data`; settle as existing (`Blocked` / `Attention`).

### 2.3 Track `compute(data)` Pure JS Function

- **SQLite Migration (`src/Perga.Storage.Sqlite/Migrations/0036_track_compute.sql`)**:
  ```sql
  ALTER TABLE tracks ADD COLUMN compute_source TEXT;
  ALTER TABLE tracks ADD COLUMN compute_rev INTEGER NOT NULL DEFAULT 0;
  ```
  - Load source in the storage aggregate for actor hydration and persist it with the compute revision and update event in one transaction.
- **DTOs (`src/Perga.Contracts/Contracts.cs`, `libs/Perga.PolicyVm/Contracts.cs`)**:
  - `TrackDto` and `track.updated` carry `bool HasCompute = false` and `long ComputeRev = 0`. Read the source explicitly using `compute_read`.
  - HTTP Track responses require `hasCompute` and `computeRev`. Replay supplies the original `false` and `0` defaults for persisted `track.updated` events written before compute support.
  - `TemplateViewsProjection`: add:
    - `JsonElement? Data = null`
    - `JsonElement? Computed = null`
    - `long ComputeRev = 0`
  - `TrackComputeResult`: `public sealed record TrackComputeResult(bool Ok, long ComputeRev, bool HasCompute, JsonElement? Computed = null, string? Diagnostic = null);`
  - `TrackComputeSnapshot`: `public sealed record TrackComputeSnapshot(long ComputeRev, string? Source, JsonElement Data, long DataRev, JsonElement? Computed = null, string? Diagnostic = null);`
- **PolicyVm Sandbox Evaluation (`libs/Perga.PolicyVm`)**:
  - Add `ComputeEvaluationResult EvaluateCompute(string jsModuleSource, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs)`:
    - Source length budget: max `65_536` UTF-8 bytes.
    - Runs in a fresh sandboxed Jint engine (`16 MB`, `200 ms`, `10,000` statements, `64` recursion depth).
    - Loads ES2022 module (no external imports allowed); resolves `default` export function, or named `compute` export function.
    - Calls `fn(dataJs, kernelJs, inputsJs)` with frozen `inputsJs` and JSON-cloned `dataJs`/`kernelJs`.
    - **Non-enumerable `_meta` on `dataJs`**: recursively mark `_meta` properties on objects in `dataJs` with `enumerable: false` (`Object.defineProperty`), so `Object.entries(data.quotes)`, `Object.keys(...)`, and `{ ...data.quotes }` are never polluted by `_meta`, while explicit `data.quotes._meta.updatedAt` reads continue to work cleanly.
    - Serializes result to `JsonElement`; requires a JSON object (`JsonValueKind.Object`), enforcing `ResourceBudget` size/depth limits.
    - Returns `(bool Ok, JsonElement? Computed, string? Error)`.
- **Single `/views` Projection Pipeline (`TrackActor.Views.cs`)**:
  - `GetTemplateViewsAsync` runs ONE unified projection pipeline on every Track:
    1. Includes durable `Data = _track.Data` with `DataRev`, `ComputeRev`, `Flow`, and `FlowRev`.
    2. When a compute source is set, evaluates it against durable facts and returns `Computed` or adds a `$compute` diagnostic. `compute_set` validates and `compute_read` evaluates against the same facts.
    3. When a template is active, evaluates `PolicyVm.ProjectViews` for `Views` and `Widgets`. On Memory Tracks the template views receive synthesized entries, with entry bodies serialized only in the template view results.
- **Kernel Lifecycle (`TrackActor.Views.cs` / `PergaKernelService`)**:
  - `SetTrackComputeAsync(trackId, code?, clear?, expectedComputeRev?, callerSessionId?, authorization?)`:
    - Governance only (Lead or HTTP human); closed Track rejected; `expectedComputeRev` checked if provided.
    - Exactly one of `code` or `clear: true` must be supplied.
    - Fail-Closed validation: before writing to SQLite, run `EvaluateCompute(source, _track.Data, kernelSnapshot, _track.TemplateInputs)`. If compilation or evaluation fails, reject with `InvalidArgument` and detailed error message — never overwrite working compute code.
    - On success (or `clear: true`): persist `compute_source` & `compute_rev + 1` in SQLite, emit `track.updated` event so clients refresh `/views`.
- **MCP Tools (`KernelMcpTools.cs`)**:
  - `compute_read`: returns `TrackComputeSnapshot` (source, `computeRev`, `data`, `dataRev`, evaluated `computed`, and any `diagnostic`).
  - `compute_set`: governance only; accepts `{ code?, clear?, expectedComputeRev? }`, returns `TrackComputeResult`.
- **HTTP Endpoints (`ApiV1Endpoints.cs`)**:
  - `GET /api/v1/tracks/{trackId}/views`: already mapped; now carries `data`, `computed`, `computeRev`.
  - `PUT /api/v1/tracks/{trackId}/compute`: body `{ code?, expectedComputeRev? }` → `TrackComputeResult`.
  - `DELETE /api/v1/tracks/{trackId}/compute`: clears Track compute → `TrackComputeResult`.
  - Regenerate OpenAPI and TypeScript wire types with `(cd fe && npm run gen:api)`.

### 2.4 Declarative `builtin:table` Binding (Zero Template Required)

Extend `perga-block widget` validation (`libs/Perga.PolicyVm/WidgetPayloadValidator.cs`, `src/Perga.Kernel/ReportWidgetValidator.cs`, `fe/core/domain/report-widget.ts`):

`builtin:table` supports template `view`, inline `data` containing a `BuiltinTableView`, and declarative `from` bindings. A widget selects one mode. The example below binds a computed array.

```json
{
  "use": "builtin:table",
  "title": "Portfolio Valuation",
  "from": "val:positions",
  "columns": [
    { "key": "id",     "label": "Ticker" },
    { "key": "price",  "label": "Price",  "format": "currency:USD", "align": "right" },
    { "key": "shares", "label": "Shares", "format": "number:0",     "align": "right" },
    { "key": "value",  "label": "Value",  "format": "currency:USD", "align": "right" },
    { "key": "weight", "label": "Weight", "format": "percent:1",    "align": "right" },
    { "key": "pnlPct", "label": "PnL",    "format": "percent:1", "sign": "always", "tone": "sign", "align": "right" }
  ],
  "summary": {
    "id": "Total",
    "value": { "from": "val:totalValue", "format": "currency:USD" }
  }
}
```

- Strict validation rules (shared between backend `WidgetPayloadValidator` and frontend Zod schema):
  - `from`, `view`, and `data` are mutually exclusive. `builtin:table` is the built-in with declarative `from` support.
  - `from`: `^(val|data):[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$` (max 256 chars, rejecting `__proto__`/`prototype`/`constructor`).
  - `columns`: 1–12 items, unique `key` (1–64 chars, not `__proto__`), `label` (1–2048 code points), optional `align` (`left|right|center`), optional `format`, optional `sign` (`auto|always`), optional `tone` (`sign|neutral|good|warn|bad|accent`).
  - `summary`: optional strict object mapping declared column keys to either a literal string or `{ from, format?, sign?, tone? }`.
  - Allowed `format` grammar: `currency:<3-letter-ISO>[:0-6]`, `percent[:0-6]`, `number[:0-6]`.
  - Declarative `builtin:table` does **not** require an active template!

### 2.5 Markdown Inline Live Values (`perga://val/...` & `perga://data/...`)

- **New domain module `fe/core/domain/report-value.ts`** (sibling of `report-source.ts`; does not touch `parseReportLink`, `parseReportSourceLink`, or `fe/core/markdown/public.ts`):
  - `parseReportValueLink(destination: string)`:
    - Matches `perga://val/<path>[?<query>]` (`root: 'val'`) or `perga://data/<path>[?<query>]` (`root: 'data'`).
    - Strictly validates path segments (non-empty `[A-Za-z0-9_-]+`, forbidding `__proto__`, `prototype`, `constructor`) and query parameters (`fmt`, `sign=auto|always`, `tone=sign|neutral|good|warn|bad|accent`).
    - Note: explicitly uses `sign=always` rather than `+` in query strings to avoid `URLSearchParams` decoding `+` as space.
    - Returns structured `ReportValueLinkTarget` (including `valid: false` on malformed under-prefix URI so bad references stay visible just like `perga://source/`).
  - `resolveReportValue(target, projection)`:
    - Walks `projection.computed` (`root === 'val'`) or `projection.data` (`root === 'data'`) safely (including numeric array indices).
    - Fact links use the nearest `_meta.updatedAt` and `_meta.source` along the fact path. Computed links use the projection's `dataRev` and `computeRev`.
  - `formatLiveValue(rawValue, options)`:
    - Single formatting authority shared by `perga://val|data/...` AND `projectDeclarativeTable`.
    - Uses `Intl.NumberFormat` (`en-US` for consistent compact numeric formatting); `null`/`undefined` formats as `'—'`; non-numeric strings render verbatim.
    - `tone: 'sign'` maps `> 0` → `'good'`, `< 0` → `'bad'`, `0`/`null`/non-number → `'neutral'`.
  - `projectDeclarativeTable(payload, projection)`:
    - Resolves `payload.from` array (up to 100 rows) and projects each column + optional `summary` row into a standard `BuiltinTableView` for `<EditorialTable>`.
- **Frontend Report Integration**:
  - `fe/web/src/features/report/document/public.tsx`: pass `templateViews` into `PreparedProseBlock` and `BlockBody`'s `textContext` (no change to `prepareReportDocument` AST caching!).
  - `fe/web/src/features/report/document/content.tsx`:
    - Extend `ReportTextContext` with `templateViews?: TemplateViewsProjection | TemplateViewsState`.
    - In `Destination`: add sibling check `parseReportValueLink(destination)`:
      - `destinationMode === 'inert'` (outlines/previews): naturally returns `body` (`label`).
      - Loading: muted fallback `label`.
      - Resolved: renders an inline button with the formatted value, semantic tone, and accessible label. Its popover shows the label, path, raw value, and fact metadata or computed snapshot revisions.
      - Error (`$compute` diagnostic or malformed URI): degrades to `label` with subtle error styling + popover showing the error message.
  - `fe/web/src/features/report/widget/public.tsx`:
    - For `payload.use === 'builtin:table'` when `'from' in payload`: project via `projectDeclarativeTable(payload, projection)` and render `<EditorialTable>` (showing diagnostic notice if `$compute` failed or `from` is not an array).
  - All module-level static arrays in `fe/` MUST be wrapped with `Object.freeze([...])` per `fe/AGENTS.md`.

---

## 3. Failure Modes, Security, and Recovery

- **Partial failure / script error**: If a Flow `run.cmd` with `into` exits non-zero, times out, outputs truncated/invalid JSON, or fails schema validation, `tracks.data` is untouched and the Flow node settles as `attention`/`blocked` with diagnostics.
- **Compute runtime error**: `compute_set` is Fail-Closed (compile + dry-run against current `data`). If a later `data_patch` triggers a runtime exception inside `compute(data)`, `/views` still succeeds with `data` intact and surfaces `TemplateViewDiagnostic("$compute", message)` so Report displays an inline diagnostic without crashing.
- **Prototype pollution / sandbox escapes**: Forbidden keys (`__proto__`, `prototype`, `constructor`) rejected in Flow `into.path`, `TemplateDataMerger`, `WidgetPayloadValidator`, and `report-value.ts` path walker. `compute(data)` runs in Jint sandbox with memory/time/statement/recursion caps.
- **Restart recovery**: `compute_source` and `compute_rev` live in SQLite `tracks` and hydrate on `TrackActor` activation alongside `data` and `flow_spec_json`.
- **Backwards compatibility**: Existing templates, `builtin:table` with `view`, `perga://wave/` links, `perga://source/` citations, and existing Flow nodes without `into` behave identically.

---

## 4. Verification Plan (L2)

1. **Backend unit & storage tests**:
   - Migration `0036_track_compute.sql` upgrades and reopens a database that includes upstream `0035_notifiable_turn_watermark_index.sql` (`Perga.Storage.Tests`).
   - `PolicyVm.Tests`: `PatchSchemalessData`, `EvaluateCompute` (valid pure function, syntax error, runtime throw, timeout/statement limit, non-object return rejection), `WidgetPayloadValidator` (declarative `builtin:table` valid & invalid cases).
   - `Perga.Kernel.Tests`: schema-less `data_patch` (merge, `$upsert`, idempotency, closed track, read-only worker denied); `compute_set` (`code`, `clear`, `expectedComputeRev` conflict, Fail-Closed rollback, `track.updated` emission); Flow `run.cmd` `into` (`stdout` merge/replace, non-zero exit / malformed JSON / truncation preserving prior `data`, 4KB task tail truncation while parsing >4KB JSON).
   - `Perga.Host.IntegrationTests`: HTTP `PATCH /data` on template-less Track, `PUT`/`DELETE /compute`, `GET /views` returning `data`/`computed`/`computeRev`, MCP `compute_read`/`compute_set`/`data_patch`.
2. **Contract regeneration**: `(cd fe && npm run gen:api)` and `(cd fe && npm run gen:api -- --check)`.
3. **Frontend unit & real browser tests**:
   - `fe/core/domain/report-value.test.ts`: URI parser, path safety, formatter (`currency`, `percent`, `number`, `sign`, `tone`), provenance extraction, `projectDeclarativeTable`, isolation from `parseReportLink` & `parseReportSourceLink`.
   - `fe/web/src/features/report/document/live-value.browser.test.tsx` (and/or existing report tests): real browser rendering of `perga://val/...` and `perga://data/...` in prose & native GFM tables, live update when `templateViews` changes, provenance popover, inert fallback, and declarative `builtin:table`.
4. **Full repo checks**:
   - `dotnet test Perga.sln`
   - `(cd fe && npm run gen:api -- --check && npm run lint && npm run build && npm test && npm run test:browser)`
5. **Two independent L2 reviews**:
   - Review 1 (GPT): correctness, data integrity, partial failure, retry/recovery, callers & tests.
   - Review 2 (independent GPT or Neon taste review): architecture, layer boundaries, over-engineering/speculative checks audit, and contract alignment.
