# First-Class `t.record(...)` Keyed Maps and Slash-Separated Live Data Paths

- **Status**: Approved for implementation (Phase 2 of Live Report Evolution)
- **Review Tier**: L2 (template schema & merger semantics, cross-runtime path contract, Flow `into.path`, PolicyVm sandbox `_meta` projection, shared conformance fixtures)
- **Scope**:
  1. Unify Live Report path syntax (`perga://data/...`, `perga://val/...`, `builtin:table` `from`, and Flow `run.cmd` `into.path`) on `/` separators so real-world keys containing `.` (e.g., `0700.HK`, `600519.SH`, `BRK.B`) work natively with zero escaping.
  2. Add first-class `t.record(valueSchema)` to template `SchemaBuilder`, with default materialization, recursive object/map merging, `$delete` key removal, and per-entry `_meta` provenance.
  3. Unify `_meta` non-enumerability across all `PolicyVm` JS entry points (`compute`, `report.views`, `headerView`, `turnContext`, `before`).
  4. Lock C# and TypeScript path & cell validation together via a shared JSON conformance fixture.

---

## 1. Motivation & Design Invariants

Real-world Live Report workloads store quote feeds and keyed entities in `tracks.data` (e.g., `quotes["0700.HK"]`, `quotes["NVDA"]`). Currently:
1. `SchemaBuilder` only offers `t.array(...)` and fixed-shape `t.object(...)`, forcing templates to store keyed maps as `items: [...]` arrays and rebuild lookup maps in both `views` and `compute`.
2. `PolicyVm` hides `_meta` from enumeration in `EvaluateCompute`, but **not** in `ProjectViews` or `BuildTemplateContext` (`headerView`, `turnContext`, `before`), which breaks `Object.entries(data.quotes)` in template views.
3. `TemplateDataMerger` only merges one nested object level (clobbering deeper fields and parent `_meta` timestamps) and has no way to delete a key from an object/map via `data_patch`.
4. Dotted paths (`perga://data/quotes.0700.HK.last`) split on `.`, breaking any real-world identifier that contains a dot (`0700.HK`, `BRK.B`, `v1.2.3`) and conflicting with Perga's existing `/` URI hierarchy (`perga://entity/lean/Main.thm_1`, `perga://plugin/...`).

**Core invariants**:
- **Single path separator (`/`)**: No dual `.` / `/` grammar compatibility layer. Existing deployments have minimal multi-segment dot paths; converging cleanly on `/` avoids permanent ambiguity.
- **Data layer decoupled from URI syntax**: `t.record(valueSchema)` enforces only safety boundaries on keys (non-empty, not `_meta`, not prototype keys, not `$`-prefixed merge operators). Path addressing enforces a CommonMark-safe segment character set that natively accepts `.` (`0700.HK`, `BRK.B`, `v1.2.3`).
- **Single source of truth per runtime + cross-runtime conformance**: C# path rules live in `Perga.Contracts.DataPath`; TS path rules live in `fe/core/domain/report-value-syntax.ts`; both test suites verify the exact same `docs/schemas/live-report-conformance.json` fixture.

---

## 2. Unified Slash Path Contract

### 2.1 Grammar
Applied uniformly to:
- Markdown live value links: `[label](perga://data/<path>?...)` and `[label](perga://val/<path>?...)`
- Declarative `builtin:table` bindings: `from: "val:<path>"` / `"data:<path>"` and `summary.<col>.from`
- Flow command output routing: `do.into.path: "<path>"`

**Rules**:
- **Total length**: `1..256` characters (excluding `perga://val/`, `perga://data/`, `val:`, `data:` prefix).
- **Separator**: `/`, with `1..16` segments (`MaxSegments = 16`). Leading `/`, trailing `/`, and empty segments (`//`) are rejected.
- **Readable segment** (`DataPath.IsValidSegment` / `isSafeReportValueSegment`):
  - Regex: `^[A-Za-z0-9._:@+-]{1,64}$`
  - Explicitly rejects `.`, `..`, `__proto__`, `prototype`, `constructor`.
  - No whitespace, no `%`, no `?`, `#`, `(`, `)`, `[`, `]`, `\`, or control chars (100% CommonMark link safe, zero `new URL()` dot-segment folding).
- **Writable segment** (`DataPath.IsValidWritablePath`, used by `FlowSyntax` and `TemplateDataMerger.MergeAtPath`):
  - Same as readable segment, additionally rejecting `_meta` and any segment starting with `$` (already excluded by the regex).
- **Parsing**: Prefix-strip (`perga://data/`, `perga://val/`, `data:`, `val:`) and split on `/` — never normalize with `new URL()`.

**Cutover note.** This release switches directly to `/` as the sole path separator. Authors must update existing multi-segment dotted paths manually.
Live Report (PR #368) saw minimal internal pre-release usage, so the release ships without dual-mode parsing or an automatic rewrite.

### 2.2 Contract Touchpoints
- `src/Perga.Contracts/DataPath.cs`: authoritative `IsValidSegment`, `TryParseReadablePath`, `TryParseWritablePath` (constants `MaxPathLength = 256`, `MaxSegmentLength = 64`, `MaxPathSegments = 16`).
- `src/Perga.Contracts/FlowSyntax.cs`: validate `into.path` via `DataPath.IsValidWritablePath`; update diagnostic message.
- `libs/Perga.PolicyVm/TemplateDataMerger.cs`: `MergeAtPath` parses with `DataPath.TryParseWritablePath` (splitting on `/`), formats error paths with `/`.
- `libs/Perga.PolicyVm/WidgetPayloadValidator.cs`: `IsBindingPath` parses with `DataPath.TryParseReadablePath`.
- `docs/schemas/flow.v1.schema.json`: update `into.path` pattern to slash-separated writable segments.
- `src/Perga.Kernel/Mcp/KernelMcpReportSupport.cs`: update `report_read(includeContract: true)` prose & binding notes/examples (`perga://data/positions/0/quantity`, slash-separated paths).
- `fe/core/domain/report-value-syntax.ts` & `fe/core/domain/report-value.ts`: align `parseReportValuePath` / `isReportValuePath` / `parseReportValueBinding` / `resolveReportValue` with `/` splitting and identical length/segment/count limits.
- `docs/schemas/live-report-conformance.json`: shared JSON fixture validated by both `Perga.PolicyVm.Tests` and `fe/core/domain/report-value.test.ts` (covering valid/invalid readable paths, writable paths, declarative table payloads, and `TableCellContent` objects).

---

## 3. First-Class `t.record(valueSchema)` & Merger Semantics

### 3.1 Schema Builder & Validator (`libs/Perga.PolicyVm`, `templates/perga-template.d.ts`)
- `SchemaPrelude.cs`: add `record: (valueSchema) => makeNode("record", { value: valueSchema })` (throwing `TypeError` if `valueSchema` is not a `__pergaSchema` node).
- `templates/perga-template.d.ts`: add `record(value: SchemaNode): SchemaNode;` to `SchemaBuilder`.
- `TemplateSchemaExtractor.cs`:
  - Add `TemplateSchemaNode? Value = null` to `TemplateSchemaNode`.
  - Update `ContainsDefaults` to include `Value?.ContainsDefaults == true`.
  - Handle `"record"` in `ExtractSchemaNodeCore` by extracting `GetOwnDataValue(obj, "value")`.
- `TemplateDataValidator.cs`:
  - `ValidateNode` case `"record"`:
    - Require `JsonValueKind.Object`.
    - Enforce entry count limit (`<= MaxArrayLength`) and `ResourceBudget`.
    - For each property (skipping `"_meta"`):
      - Reject empty keys, `ForbiddenKeys` (`__proto__`, `constructor`, `prototype`), and keys starting with `"$"` (reserved for merge operators).
      - Validate entry value against `schema.Value!` at path `$"{path}.{prop.Name}"` (or `prop.Name` at root).
  - `FillDefaults` (`MaterializeDefaults`):
    - When `value is JsonObject obj && schema.Kind == "record" && schema.Value is { } valueSchema`, recurse into each non-`_meta` property value and stamp `obj["_meta"]` when any child default materialized.

### 3.2 Recursive Object/Record Merge, `$delete`, and Per-Entry `_meta` (`TemplateDataMerger.cs`)
Refactor `MergeObjectAndStamp` into a bounded recursive object merger (respecting `MaxDepth` and `ResourceBudget`) with consistent semantics at every nesting level:
1. **Keyed Array Delta** (preserved):
   - Triggered when `!replaceField`, patch value is an object, and either (a) it contains `$upsert`, or (b) it contains `$delete` and the previous value at that key is a `JsonValueKind.Array`.
   - Routes to existing `MergeKeyedArray`.
2. **Object / Record Merge with optional `$delete`**:
   - Triggered when patch value is an object (and not routed to Keyed Array Delta):
     - If the patch object contains `$delete` (and previous is `Object` or `Undefined`):
       - Validate `$delete` is an array of non-empty strings rejecting `_meta`, `ForbiddenKeys`, and `$`-prefixed strings.
       - Reject if previous value is a non-object scalar (`Number`/`String`/`Boolean`/`Null`).
       - Reject any other `$`-prefixed key in the patch object (`"Unsupported patch operator '...'"`).
       - If previous is `Undefined` and ONLY `$delete` is present (no sibling business keys): idempotent no-op (do not fabricate an empty object or array).
       - Apply `$delete` first (removing listed keys from the working object), then merge any sibling keys present in the same patch object (starting fresh for a key that was both deleted and re-added, while preserving prior `_meta` if canonical content ended up identical).
     - Recursively merge nested object entries:
       - Existing untouched sibling entries keep their exact data and `_meta` untouched.
       - When a patch entry is an object and the existing entry is also an object (and not `replaceField` and not deleted in the same patch), recursively merge its properties.
       - Stamp `_meta` on a nested object **only** if its canonical JSON without `_meta` changed (or it is newly created, or `stampUnchanged` is true); otherwise preserve its existing `_meta`!
     - On `replaceField == true` (Flow `into` with `mode: "replace"`):
       - Stale keys not present in the incoming object are removed.
       - Surviving object entries that existed previously and have identical canonical JSON without `_meta` preserve their previous `_meta`; newly added or changed entries receive fresh `_meta`.
3. **Idempotency**:
   - Repeating the same patch (including deleting an already-absent key) produces a byte-identical `JsonElement`, preserving `_meta` and `dataRev`.

### 3.3 Unified `_meta` Hiding Across All `PolicyVm` JS Entry Points
- Extract a single internal helper `PolicyVm.PrepareSandboxedData(Engine engine, JsonElement data, ref ResourceBudget budget)` (or `ParseSandboxedData`) that normalizes the root JSON object, parses it into Jint, and runs `HideDataMetadata` recursively.
- Call it consistently in:
  1. `PolicyVm.Compute.cs` (`EvaluateCompute`)
  2. `PolicyVm.V2.cs` (`ProjectViews` and compile-time view smoke check)
  3. `PolicyVm.cs` (`BuildTemplateContext` — covering `headerView`, `turnContext`, and `before`)

---

## 4. Failure Modes & Verification Plan (L2)

- **Partial failure / invalid paths**: Invalid `/` paths (`//`, `/a`, `a/`, `a/../b`, `a/./b`, `a/__proto__`, `a/_meta` on writable path, >16 segments, >256 chars, >64 char segment, whitespace/parens/`%`) rejected deterministically on both C# and TS.
- **Invalid `$delete` / `$` operators**: Reject non-array `$delete`, non-string/empty/`_meta`/forbidden keys in `$delete`, `$delete` on scalar target, and unknown `$foo` operators; preserve prior `data` and `dataRev`.
- **Conformance**: Both `Perga.PolicyVm.Tests` and `fe/core/domain/report-value.test.ts` load and assert `docs/schemas/live-report-conformance.json`.
- **Host Gate Checks**:
  - `dotnet build Perga.sln -m:2 --nologo`
  - Serial `dotnet test` across affected .NET test projects (`Perga.PolicyVm.Tests`, `Perga.Kernel.Tests`, `Perga.Host.IntegrationTests`, `Perga.Storage.Tests`)
  - `(cd templates && npx tsc --noEmit)` (verify `perga-template.d.ts` and all built-in templates typecheck cleanly)
  - `(cd fe && npm run lint && npm run build && npm test && npm run test:browser -- live-value.browser.test.tsx)`
- **L2 Review**: Two independent reviews — independent read-only GPT correctness/integrity review + Neon Lead taste & edge-case review.
