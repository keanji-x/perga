using System.Text.Json;
using System.Text.Json.Serialization;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.ReportDoc;

namespace Perga.Kernel.Mcp;

internal static class KernelMcpReportSupport
{
    private static readonly ReportDocEngine ScopedRenderer = new();
    private static readonly JsonElement CachedBlockContract = JsonHelpers.ParseClone(BlockContractJson);

    internal const string ReportReadSchemaJson = """
        {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "trackId": {
              "type": "string",
              "minLength": 1,
              "description": "Omit for the current Track. A different Track ID returns a read-only snapshot without a read anchor."
            },
            "format": {
              "type": "string",
              "enum": ["full", "blocks", "markdown", "outline"],
              "description": "Response projection. Defaults to 'full'. Use 'blocks' or 'markdown' to avoid duplicating content, or 'outline' for a compact section/block index."
            },
            "sectionH1": {
              "type": "string",
              "description": "Optional H1 section title filter. Returns only blocks in that section. Reads of the current Track include a scoped ReadAnchor (wholeDocumentRead=false)."
            },
            "blockIds": {
              "type": "array",
              "minItems": 1,
              "items": { "type": "string", "minLength": 1 },
              "description": "Optional non-empty block ID allowlist. Returns only matching blocks. Reads of the current Track include a scoped ReadAnchor (wholeDocumentRead=false)."
            },
            "includeContract": {
              "type": "boolean",
              "description": "When true, includes the authoring contract and examples for Markdown prose and perga-block widgets."
            }
          }
        }
        """;

    internal const string ReportCommitSchemaJson = """
        {
          "type": "object",
          "required": ["ops"],
          "properties": {
            "anchor": {
              "type": ["object", "null"],
              "required": ["docRev", "knownBlockRevs", "wholeDocumentRead"],
              "properties": {
                "docRev": { "type": "integer", "minimum": 0 },
                "knownBlockRevs": {
                  "type": "object",
                  "additionalProperties": { "type": "integer", "minimum": 0 }
                },
                "wholeDocumentRead": { "type": "boolean" }
              },
              "description": "ReadAnchor from report_read or report_commit. Compact receipts keep whole-document scope only when the caller anchor was current."
            },
            "ops": {
              "type": "array",
              "minItems": 1,
              "items": {
                "oneOf": [
                  {
                    "type": "object",
                    "required": ["op", "sectionH1"],
                    "description": "Provide markdown, newSectionH1, or both. Use at most one of beforeBlockId and afterBlockId.",
                    "properties": {
                      "op": { "type": "string", "const": "replace_section" },
                      "sectionH1": { "type": "string", "minLength": 1, "description": "Single-line H1 title of the target section." },
                      "markdown": { "type": "string", "description": "New section body. Omit with newSectionH1 to rename while keeping blocks; pass blank markdown alone to delete an existing section." },
                      "newSectionH1": { "type": "string", "minLength": 1, "description": "New single-line H1 title for the section." },
                      "beforeBlockId": { "type": "string", "minLength": 1, "description": "Place the section before this block, which must be outside the target section." },
                      "afterBlockId": { "type": "string", "minLength": 1, "description": "Place the section after this block, which must be outside the target section." }
                    }
                  },
                  {
                    "type": "object",
                    "required": ["op", "target", "replacement"],
                    "properties": {
                      "op": { "type": "string", "const": "edit_block" },
                      "id": { "type": ["string", "null"], "minLength": 1, "description": "Optional prose block ID. Omit to match unique prose text across the report." },
                      "target": { "type": "string", "minLength": 1, "description": "Exact text that occurs once in the specified block or, without an ID, once across all prose blocks." },
                      "replacement": { "type": "string", "description": "Replacement text. Use an empty string to delete the match." }
                    }
                  },
                  {
                    "type": "object",
                    "required": ["op"],
                    "properties": {
                      "op": { "type": "string", "enum": ["upsert", "upsert_block"] },
                      "id": { "type": "string", "minLength": 1 },
                      "blockKind": { "type": "string", "enum": ["prose", "widget"], "description": "Omit to keep the existing kind on update or default to prose on insert." },
                      "markdown": { "type": "string" },
                      "payload": {},
                      "position": { "type": "integer", "minimum": 0, "description": "Omit to append on insert (or when moving to another existing section) and keep position on in-section updates." },
                      "sectionH1": { "type": "string", "minLength": 1, "description": "Single-line H1 title to assign to the block." }
                    }
                  },
                  {
                    "type": "object",
                    "required": ["op", "id"],
                    "properties": {
                      "op": { "type": "string", "enum": ["delete", "delete_block"] },
                      "id": { "type": "string", "minLength": 1 }
                    }
                  },
                  {
                    "type": "object",
                    "required": ["op", "id", "toIndex"],
                    "properties": {
                      "op": { "type": "string", "enum": ["move", "move_block"] },
                      "id": { "type": "string", "minLength": 1 },
                      "toIndex": { "type": "integer", "minimum": 0 }
                    }
                  }
                ]
              }
            },
            "summary": { "type": "string" },
            "commitMessage": { "type": "string" },
            "includeDocument": {
              "type": "boolean",
              "description": "Defaults to false (compact receipt with docRev, summary, anchor, changes, diagnostics). Set true to include renderedMarkdown, blocks, and a whole-document anchor."
            }
          }
        }
        """;

    internal const string UserAskSchemaJson = """
        {
          "type": "object",
          "required": ["questions"],
          "properties": {
            "questions": {
              "type": "array",
              "minItems": 1,
              "items": {
                "type": "object",
                "required": ["question", "options"],
                "properties": {
                  "question": { "type": "string", "minLength": 1 },
                  "options": {
                    "type": "array",
                    "minItems": 1,
                    "items": { "type": "string", "minLength": 1 }
                  }
                }
              }
            }
          }
        }
        """;

    internal const string TerminalReadSchemaJson = """
        {
          "type": "object",
          "required": ["terminalId"],
          "properties": {
            "terminalId": { "type": "string", "minLength": 1 },
            "scrollOffset": { "type": "integer" },
            "waitFor": { "type": "string", "enum": ["none", "elapsed", "change", "text"] },
            "waitMs": { "type": "integer", "minimum": 0 },
            "settleMs": { "type": "integer", "minimum": 0 }
          }
        }
        """;

    internal const string TerminalInputSchemaJson = """
        {
          "type": "object",
          "required": ["terminalId", "kind", "payload"],
          "properties": {
            "terminalId": { "type": "string", "minLength": 1 },
            "kind": { "type": "string", "enum": ["text", "keys", "paste", "submit"] },
            "payload": {
              "description": "Action payload matching kind: string or {text} for text/paste/submit, or key sequence string/array for keys."
            }
          }
        }
        """;

    internal sealed record ReportReadOptions(string Format, string? SectionH1, HashSet<string>? BlockIds, bool IncludeContract)
    {
        public bool IsScoped => SectionH1 is not null || BlockIds is not null;
    }

    internal static ReportReadOptions ParseReadOptions(JsonElement args) => new(
        ParseReadFormat(args), ParseOptionalSectionFilter(args), ParseOptionalBlockIdFilter(args),
        ParseOptionalBool(args, ["includeContract"]));

    internal static JsonElement FormatReportReadResponse(
        ReportReadResult res,
        ReportReadOptions options,
        Perga.PolicyVm.TemplateViewsProjection? values,
        out ReadAnchor anchor)
    {
        var blocks = ReportBlockSelection.FilterBlocks(res.Blocks, options.SectionH1, options.BlockIds);
        anchor = ProjectReadAnchor(res.Anchor, options, blocks);
        var markdown = options.IsScoped && options.Format is "full" or "markdown"
            ? ScopedRenderer.RenderMarkdown(new ReportDocument(res.DocRev, res.Summary, string.Empty, blocks), withMarkers: true)
            : res.RenderedMarkdown;
        var report = new McpReportReadResponse(
            DocRev: res.DocRev, Summary: res.Summary, Sections: null, RenderedMarkdown: markdown,
            Blocks: blocks, OutlineBlocks: null, Tasks: SummarizeTasks(res.Tasks), Anchor: anchor,
            Diagnostics: WithComputeDiagnostics(res.Diagnostics, values), BlockContract: null,
            Data: values?.Data, Computed: values?.Computed, ComputeRev: values?.ComputeRev,
            DataRev: res.DataRev,
            PinnedMarkdown: string.IsNullOrEmpty(res.PinnedMarkdown) ? null : res.PinnedMarkdown,
            PinnedRev: res.PinnedRev);
        return FormatReportProjection(report, options);
    }

    internal static JsonElement FormatReportSnapshotResponse(
        string trackId,
        ReportSnapshot snapshot,
        ReportReadOptions options)
    {
        var report = new McpReportReadResponse(
            DocRev: snapshot.DocRev, Summary: snapshot.Summary, Sections: null, RenderedMarkdown: snapshot.RenderedMarkdown,
            Blocks: snapshot.Blocks, OutlineBlocks: null, Tasks: null, Anchor: null,
            Diagnostics: WithComputeDiagnostics(snapshot.Diagnostics, snapshot.Values), BlockContract: null,
            Data: snapshot.Values?.Data, Computed: snapshot.Values?.Computed, ComputeRev: snapshot.Values?.ComputeRev,
            Refs: snapshot.Values?.Refs,
            DataRev: snapshot.DataRev, TrackId: trackId, ReadOnly: true,
            PinnedMarkdown: string.IsNullOrEmpty(snapshot.PinnedMarkdown) ? null : snapshot.PinnedMarkdown,
            PinnedRev: snapshot.PinnedRev);
        return FormatReportProjection(report, options);
    }

    private static IReadOnlyList<ReportDiagnosticDto> WithComputeDiagnostics(
        IReadOnlyList<ReportDiagnosticDto> diagnostics, Perga.PolicyVm.TemplateViewsProjection? values) =>
        values is null ? diagnostics : [.. diagnostics, .. values.Diagnostics.Select(
            diagnostic => new ReportDiagnosticDto("error", diagnostic.View, diagnostic.Message))];

    private static JsonElement FormatReportProjection(
        McpReportReadResponse report,
        ReportReadOptions options)
    {
        var format = options.Format;
        var blocks = report.Blocks!;
        return JsonHelpers.ToElement(report with
        {
            Sections = format == "outline" ? ReportBlockSelection.CollectOrderedSections(blocks) : null,
            RenderedMarkdown = format is "full" or "markdown" ? report.RenderedMarkdown : null,
            Blocks = format is "full" or "blocks" ? blocks : null,
            OutlineBlocks = format == "outline"
                ? blocks.Select(b => new ReportOutlineBlock(b.Id, b.Rev, b.Kind, b.SectionH1)).ToArray()
                : null,
            BlockContract = options.IncludeContract ? CachedBlockContract : null
        });
    }

    private static ReadAnchor ProjectReadAnchor(
        ReadAnchor wholeAnchor, ReportReadOptions options, IReadOnlyList<ReportBlock> selected)
    {
        if (options.Format == "outline")
            return new ReadAnchor(wholeAnchor.DocRev, new Dictionary<string, int>(StringComparer.Ordinal), WholeDocumentRead: false);
        if (!options.IsScoped)
            return wholeAnchor;

        return new ReadAnchor(wholeAnchor.DocRev,
            selected.ToDictionary(b => b.Id, b => b.Rev, StringComparer.Ordinal), WholeDocumentRead: false);
    }

    private static void RequireLocalReportCommit(JsonElement args, string trackId)
    {
        if (JsonHelpers.TryGetPropertyIgnoreCase(args, ["trackId"], out var target) &&
            target.ValueKind != JsonValueKind.Null &&
            (target.ValueKind != JsonValueKind.String || target.GetString() != trackId))
        {
            throw KernelException.InvalidArgument(
                "report_commit only supports writing the caller's Track. Omit 'trackId' or use the caller's Track ID.");
        }
    }

    internal static ReportCommitRequest ParseReportCommitArgs(JsonElement args, string trackId)
    {
        RequireLocalReportCommit(args, trackId);
        var anchor = ParseCommitAnchor(args);

        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["ops"], out var opsElem) ||
            opsElem.ValueKind != JsonValueKind.Array)
        {
            throw KernelException.InvalidArgument(
                "Missing 'ops' array. Example: [{\"op\":\"replace_section\",\"sectionH1\":\"Overview\",\"markdown\":\"...\"}].");
        }

        var ops = new List<BlockOp>();
        foreach (var opElem in opsElem.EnumerateArray())
        {
            ops.Add(ParseBlockOp(opElem));
        }

        return new ReportCommitRequest(anchor, ops, OptionalString(["summary"]),
            OptionalString(["commitMessage", "commit_message", "message"]));

        string? OptionalString(ReadOnlySpan<string> keys) =>
            JsonHelpers.TryGetPropertyIgnoreCase(args, keys, out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString()
                : null;
    }

    internal static bool UsesImplicitCommitAnchor(JsonElement args) =>
        !JsonHelpers.TryGetPropertyIgnoreCase(args, ["anchor"], out var anchor) || anchor.ValueKind == JsonValueKind.Null;

    private static ReadAnchor? ParseCommitAnchor(JsonElement args)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["anchor"], out var element) || element.ValueKind == JsonValueKind.Null)
            return null;

        const string invalid = "Invalid 'anchor' object. Expected {\"docRev\":0,\"knownBlockRevs\":{\"b_1234\":1},\"wholeDocumentRead\":true}.";
        if (element.ValueKind != JsonValueKind.Object)
            throw KernelException.InvalidArgument(invalid);

        // A supplied object must carry all three fields, even when default values would deserialize.
        try
        {
            if (JsonHelpers.TryGetPropertyIgnoreCase(element, ["docRev"], out _) &&
                JsonHelpers.TryGetPropertyIgnoreCase(element, ["wholeDocumentRead"], out _) &&
                JsonHelpers.Deserialize<ReadAnchor>(element) is { DocRev: >= 0, KnownBlockRevs: not null } anchor &&
                anchor.KnownBlockRevs.Values.All(rev => rev >= 0))
                return anchor;
        }
        catch (JsonException)
        {
            throw KernelException.InvalidArgument(invalid);
        }
        throw KernelException.InvalidArgument(invalid);
    }

    private static BlockOp ParseBlockOp(JsonElement opElem)
    {
        var type = ReadBlockOpString(opElem, ["op", "type", "kind"], required: true)!;
        var normalized = type.Replace("_", "", StringComparison.Ordinal).ToLowerInvariant();

        switch (normalized)
        {
            case "replacesection" or "replacesectionop":
                return new BlockOp.ReplaceSectionOp(
                    ReadBlockOpString(opElem, ["sectionH1", "section_h1", "h1"], required: true)!,
                    ReadBlockOpString(opElem, ["markdown"], allowBlank: true),
                    ReadBlockOpString(opElem, ["newSectionH1"]),
                    ReadBlockOpString(opElem, ["beforeBlockId"]),
                    ReadBlockOpString(opElem, ["afterBlockId"]));

            case "editblock" or "editblockop":
            {
                var id = ReadBlockOpString(opElem, ["id", "blockId", "block_id"], required: false);
                var target = ReadBlockOpString(opElem, ["target"], required: true, allowBlank: true)!;
                if (target.Length == 0)
                {
                    throw KernelException.InvalidArgument("BlockOp argument 'target' must be a non-empty string.");
                }

                return new BlockOp.EditBlockOp(
                    id, target, ReadBlockOpString(opElem, ["replacement"], required: true, allowBlank: true)!);
            }

            case "upsert" or "upsertblock" or "upsertblockop":
            {
                ReportBlockKind? blockKind = null;
                if (ReadBlockOpString(opElem, ["blockKind", "block_kind"]) is { } kind)
                {
                    if (!Enum.TryParse<ReportBlockKind>(kind, ignoreCase: true, out var parsedKind) ||
                        !string.Equals(kind, Enum.GetName(parsedKind), StringComparison.OrdinalIgnoreCase))
                    {
                        throw KernelException.InvalidArgument("UpsertBlockOp 'blockKind' must be 'prose' or 'widget'.");
                    }

                    blockKind = parsedKind;
                }

                int? position = null;
                if (JsonHelpers.TryGetPropertyIgnoreCase(opElem, ["position"], out var posElem) &&
                    posElem.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined))
                {
                    if (posElem.ValueKind != JsonValueKind.Number || !posElem.TryGetInt32(out var posVal) || posVal < 0)
                    {
                        throw KernelException.InvalidArgument("UpsertBlockOp 'position' must be a non-negative integer.");
                    }
                    position = posVal;
                }

                JsonElement? payload = null;
                if (JsonHelpers.TryGetPropertyIgnoreCase(opElem, ["payload"], out var payElem) &&
                    payElem.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined))
                {
                    payload = payElem.Clone();
                }

                return new BlockOp.UpsertBlockOp(
                    ReadBlockOpString(opElem, ["id", "blockId", "block_id"]),
                    blockKind,
                    ReadBlockOpString(opElem, ["markdown"], allowBlank: true),
                    payload,
                    position,
                    ReadBlockOpString(opElem, ["sectionH1"]));
            }

            case "delete" or "deleteblock" or "deleteblockop":
                return new BlockOp.DeleteBlockOp(ReadBlockOpString(opElem, ["id", "blockId", "block_id"], required: true)!);

            case "move" or "moveblock" or "moveblockop":
            {
                if (!JsonHelpers.TryGetPropertyIgnoreCase(opElem, ["toIndex", "to_index"], out var idxElem) ||
                    idxElem.ValueKind != JsonValueKind.Number ||
                    !idxElem.TryGetInt32(out var toIndex))
                {
                    throw KernelException.InvalidArgument("MoveBlockOp requires integer 'toIndex'.");
                }

                return new BlockOp.MoveBlockOp(ReadBlockOpString(opElem, ["id", "blockId", "block_id"], required: true)!, toIndex);
            }

            default:
                throw KernelException.InvalidArgument(
                    $"Unsupported BlockOp type '{type}'. Supported ops: replace_section ({{op,sectionH1,markdown?,newSectionH1?,beforeBlockId?,afterBlockId?}}), edit_block ({{op,id?,target,replacement}}), upsert ({{op,id?,blockKind?,markdown?,payload?,position?,sectionH1?}}), delete ({{op,id}}), move ({{op,id,toIndex}}).");
        }
    }

    private static string? ReadBlockOpString(JsonElement obj, ReadOnlySpan<string> keys, bool required = false, bool allowBlank = false)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(obj, keys, out var elem))
        {
            return required
                ? throw KernelException.InvalidArgument($"Required BlockOp argument '{keys[0]}' was missing.")
                : null;
        }

        if (!required && elem.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return null;
        }

        var value = elem.ValueKind == JsonValueKind.String ? elem.GetString() : null;
        if (value is null || (!allowBlank && string.IsNullOrWhiteSpace(value)))
        {
            var expectation = allowBlank ? "a string" : "a non-blank string";
            throw KernelException.InvalidArgument($"BlockOp argument '{keys[0]}' must be {expectation}.");
        }

        return value;
    }

    internal static bool ParseIncludeDocumentArg(JsonElement args) =>
        ParseOptionalBool(args, ["includeDocument", "include_document"]);

    internal static JsonElement FormatReportCommitResponse(ReportReadResult res, bool includeDocument)
    {
        var receipt = new McpReportCommitReceipt(
            DocRev: res.DocRev,
            Summary: res.Summary,
            Anchor: res.Anchor,
            Changes: res.Changes ?? [],
            Diagnostics: res.Diagnostics,
            RenderedMarkdown: includeDocument ? res.RenderedMarkdown : null,
            Blocks: includeDocument ? res.Blocks : null);
        return JsonHelpers.ToElement(receipt);
    }

    internal static ReadAnchor ProjectCommitAnchor(ReportReadResult res, ReadAnchor callerAnchor, bool includeDocument) =>
        includeDocument || (callerAnchor.WholeDocumentRead && callerAnchor.DocRev == res.DocRev - 1)
            ? res.Anchor
            : BuildScopedCommitAnchor(res, callerAnchor, res.Changes ?? []);

    private static ReadAnchor BuildScopedCommitAnchor(
        ReportReadResult res, ReadAnchor callerAnchor, IReadOnlyList<BlockChangeRecord> changes)
    {
        var scopedRevs = new Dictionary<string, int>(StringComparer.Ordinal);
        if (callerAnchor.KnownBlockRevs is { } knownRevs)
        {
            foreach (var block in res.Blocks)
            {
                if (knownRevs.TryGetValue(block.Id, out var observedRev))
                {
                    scopedRevs.Add(block.Id, observedRev);
                }
            }
        }

        foreach (var change in changes)
        {
            if (change.CurrentRev is not { } currentRev)
            {
                scopedRevs.Remove(change.Id);
            }
            else if (change.PreviousRev is not { } previousRev)
            {
                scopedRevs[change.Id] = currentRev;
            }
            else if (scopedRevs.TryGetValue(change.Id, out var observedRev))
            {
                // A substring match does not reveal the rest of the block.
                if (observedRev == previousRev)
                    scopedRevs[change.Id] = currentRev;
                // A higher revision may belong to a deleted block with the same ID.
                else if (observedRev > previousRev)
                    scopedRevs.Remove(change.Id);
            }
        }

        return new ReadAnchor(res.DocRev, scopedRevs, WholeDocumentRead: false);
    }

    internal const int McpSummaryMaxChars = 400;

    internal static string? BoundMcpSummary(string? text, int maxChars = McpSummaryMaxChars)
    {
        if (string.IsNullOrWhiteSpace(text))
            return null;
        var trimmed = text.Trim();
        if (trimmed.Length <= maxChars)
            return trimmed;
        var cut = Math.Max(0, maxChars - 3);
        if (cut > 0 && char.IsHighSurrogate(trimmed[cut - 1]))
            cut--;
        return trimmed[..cut] + "...";
    }

    private static McpReportTaskSummary[] SummarizeTasks(IReadOnlyList<TaskDto> tasks) =>
        tasks.Where(static task => task.ArchivedAtMs is null).Select(task => new McpReportTaskSummary(
            task.Id, task.TaskKey, task.Kind, JsonHelpers.GetStringProperty(task.Context, "title"),
            task.Status, task.Outcome, BoundMcpSummary(task.OutcomeSummary ?? task.StatusDetail), task.RunCount,
            task.SessionId, task.DependsOn.Count > 0 ? task.DependsOn : null)).ToArray();

    private static string ParseReadFormat(JsonElement args)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["format"], out var elem) ||
            elem.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return "full";
        }

        if (elem.ValueKind != JsonValueKind.String)
        {
            throw KernelException.InvalidArgument("Argument 'format' must be one of: full, blocks, markdown, outline.");
        }

        var normalized = elem.GetString()?.Trim().ToLowerInvariant();
        return normalized switch
        {
            "full" or "blocks" or "markdown" or "outline" => normalized,
            _ => throw KernelException.InvalidArgument(
                $"Invalid report read format '{elem.GetString()}'. Expected one of: full, blocks, markdown, outline.")
        };
    }

    private static string? ParseOptionalSectionFilter(JsonElement args)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["sectionH1"], out var elem) ||
            elem.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return null;
        }

        if (elem.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(elem.GetString()))
        {
            throw KernelException.InvalidArgument("Argument 'sectionH1' must be a non-empty string.");
        }

        var trimmed = elem.GetString()!.Trim();
        return trimmed.StartsWith("# ", StringComparison.Ordinal) ? trimmed[2..].Trim() : trimmed;
    }

    private static HashSet<string>? ParseOptionalBlockIdFilter(JsonElement args)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, ["blockIds"], out var elem) ||
            elem.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return null;
        }

        if (elem.ValueKind != JsonValueKind.Array)
        {
            throw KernelException.InvalidArgument("Argument 'blockIds' must be an array of non-empty block ID strings.");
        }

        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in elem.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(item.GetString()))
            {
                throw KernelException.InvalidArgument("Each entry in 'blockIds' must be a non-empty string.");
            }

            ids.Add(item.GetString()!.Trim());
        }

        if (ids.Count == 0)
        {
            throw KernelException.InvalidArgument("Argument 'blockIds' must contain at least one block ID.");
        }

        return ids;
    }

    private static bool ParseOptionalBool(JsonElement args, ReadOnlySpan<string> names)
    {
        if (!JsonHelpers.TryGetPropertyIgnoreCase(args, names, out var elem) ||
            elem.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return false;
        }

        if (elem.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw KernelException.InvalidArgument($"Argument '{names[0]}' must be a boolean.");
        }

        return elem.GetBoolean();
    }

    private const string BlockContractJson = """
        {
          "fenceSyntax": "```perga-block widget\n<json>\n```",
          "ops": {
            "replaceSection": { "op": "replace_section", "sectionH1": "Progress", "newSectionH1": "Results", "markdown": "The checks passed.", "beforeBlockId": "b_5678" },
            "editBlock": { "op": "edit_block", "target": "Draft: ", "replacement": "" },
            "upsert": { "op": "upsert", "id": "b_1234", "sectionH1": "Results", "position": 0 },
            "delete": { "op": "delete", "id": "b_1234" },
            "move": { "op": "move", "id": "b_1234", "toIndex": 0 }
          },
          "kinds": {
            "prose": {
              "notes": "Write standard Markdown, including native tables, code fences and links. Use [label](perga://val/<path>?fmt=...&sign=...&tone=...) for a computed value, perga://data/<path> for a local fact, or perga://ref/<mount>/<path> for a mounted fact. Separate path segments with /. Dots are part of a key. Array indexes are allowed. All query parameters are optional. The label is the fallback text. Format, sign, and tone use the live table options.",
              "liveValueExamples": [
                "[Total](perga://val/total?fmt=currency:USD:2&sign=always&tone=sign)",
                "[Quantity](perga://data/positions/0/quantity?fmt=number:0)",
                "[Latest quote](perga://data/quotes/0700.HK/last)",
                "[Mounted quote](perga://ref/market/0700.HK/last)"
              ]
            },
            "widget": {
              "required": ["use"],
              "notes": "Flow accepts only presentation fields. HTML widgets require from and a bundled asset. Editorial built-ins require either data (strict inline JSON object, up to 32,768 bytes when serialized as compact UTF-8 JSON with the default .NET encoder) or from (a safe val:, data:, or ref: path of at most 256 characters pointing to the same component data shape). Tables can additionally use columns and optional summary with from to project an array of rows. Optional presentation fields include height, chrome (seamless or framed), and title.",
              "example": { "use": "./widgets/range-axis.html", "from": "val:valuationAxis", "height": 210, "chrome": "seamless" },
              "flowExample": { "use": "builtin:flow" },
              "builtins": {
                "builtin:flow": { "notes": "Displays the committed Track Flow and its execution state." },
                "builtin:metrics": {
                  "example": { "use": "builtin:metrics", "data": { "items": [{ "label": "Latency", "value": "42 ms", "delta": "−8 ms", "tone": "good", "note": "p95", "sparkline": [50, 42] }] } },
                  "notes": "Inline or bound data requires items (1–6 strict objects). Each item requires label (1–120 code points) and value (1–64). Optional nullable fields are delta (string up to 64), tone (neutral, good, warn, bad, accent), note (string up to 160), and sparkline (2–24 finite numbers). Data also accepts optional nullable title and summary (strings up to 2048 code points)."
                },
                "builtin:scale": {
                  "example": { "use": "builtin:scale", "data": { "unit": "ms", "current": { "value": 42, "label": "Baseline", "display": "42 ms" }, "points": [{ "value": 35 }, { "value": 50, "label": "SLO", "display": "50 ms", "emphasis": true, "tone": "warn", "note": "Upper bound" }] } },
                  "notes": "Inline or bound data requires points (2–8 strict objects). Each point requires a finite value. Optional nullable fields are label and display (strings up to 64 code points), emphasis (boolean), tone (neutral, good, warn, bad, accent), and note (string up to 512). Optional nullable current is a strict object with finite value and optional nullable label and display (strings up to 64). Optional nullable unit, title, and summary are strings up to 32, 2048, and 2048 code points respectively."
                },
                "builtin:sankey": {
                  "example": { "use": "builtin:sankey", "data": { "unit": "$B", "nodes": [{ "id": "sales", "label": "Sales" }, { "id": "profit", "label": "Profit", "tone": "accent" }], "links": [{ "source": "sales", "target": "profit", "value": 12.5 }] } },
                  "bindingExample": { "use": "builtin:sankey", "from": "val:incomeFlow" },
                  "notes": "Strict data requires nodes (2–32) and links (1–64). Nodes require a unique id (1–64 UTF-16 code units, excluding __proto__) and label (1–120 code points). Optional nullable node fields are emphasis (boolean), display and delta (up to 64 code points), tone and note. Links require source and target node IDs and a finite value in [1e-12, 1e15]. Link tone and note are optional and nullable. Each directed edge is unique and the graph must be acyclic. Tone is neutral, good, warn, bad, or accent. Notes are up to 512 code points. Optional nullable title and summary are up to 2048 code points, unit up to 32, and baseValue is a share denominator in the same range as value (defaults to the largest node amount)."
                },
                "builtin:table": {
                  "dataShape": { "columns": [{ "key": "cost", "label": "Cost", "align": "right" }], "rows": [{ "cost": { "text": "$24", "tone": "good", "check": true, "meter": 0.75 } }] },
                  "bindingExample": { "use": "builtin:table", "from": "val:positions", "columns": [{ "key": "symbol", "label": "Symbol" }, { "key": "change", "label": "Change", "align": "right", "format": "currency:USD:2", "sign": "always", "tone": "sign" }], "summary": { "symbol": "Total", "change": { "from": "val:totalChange", "format": "currency:USD:2", "sign": "always", "tone": "sign" } } },
                  "bindingNotes": "Set from to val:<path> for computed rows, data:<path> for local stored rows, or ref:<mount>/<path> for mounted rows. Separate path segments with /, e.g. ref:market/0700.HK/history. Supply 1–12 columns with unique keys, labels, and optional align, format, sign, tone, and boolean markdown. Row cells may be scalars or standard TableCellContent objects as described below. Summary maps column keys to literal strings or objects with from and optional format, sign, and tone. Format accepts currency:<ISO code>[:0–6], percent[:0–6], or number[:0–6]. Sign accepts auto or always. Tone accepts sign, neutral, good, warn, bad, or accent.",
                  "notes": "Required columns (1–12) and rows (0–100), optional nullable title and summary (strings up to 2048 Unicode code points). Columns have a unique key (1–64 characters, excluding __proto__), label (1–2048 Unicode code points), and optional align (left, right, center). Rows map keys to strings, null, or strict cells with required text and optional tone, code, tag, check, markdown, meter. In inline data, cell strings, text, code, and tag are limited to 2048 Unicode code points. Tone is neutral, good, warn, bad, or accent. Check and markdown are booleans. Meter is null or a finite number from 0 to 1. Missing and null cells display as an em dash. Undeclared row keys are ignored."
                },
                "builtin:list": {
                  "dataShape": { "items": [{ "id": "review", "title": "Review the change", "badge": "Ready", "tone": "good" }] },
                  "notes": "Required items (0–100), optional nullable title, summary, and groups (up to 100 strings). Item id (1–120 characters) and title (1–2048 Unicode code points) are required. Session and task IDs are 1–160 characters. Other strings are limited to 2048 Unicode code points. Status is done, running, pending, or blocked and defaults to pending. Optional nullable item fields are date, subtitle, badge, tone, meta, sessionId, taskKey, group, summary, bullets, note, table, checks. Tone uses the table cell values. Bullets are up to 12 strings. Table uses the builtin:table shape. Checks are up to 16 objects with label, status (pass, running, fail, pending), and optional nullable detail, command, output. "
                }
              },
              "iframePostMessage": {
                "notes": "Send ready to request the current theme and bound data. Resize height uses CSS pixels. File intents use workspace-relative paths. The theme scheme is light or dark. Theme tokens are a map of keys to string values that the iframe can apply to its CSS variables.",
                "cssThemeTokens": { "bg": "--bg", "paper": "--paper", "surface": "--paper", "text": "--text", "text2": "--text-2", "text3": "--text-3", "hairline": "--hairline", "accent": "--accent", "fontSans": "--font-sans", "fontSerif": "--font-serif", "fontMono": "--font-mono" },
                "widgetToHost": [
                  { "type": "perga:ready" },
                  { "type": "perga:resize", "height": 210 },
                  { "type": "perga:intent", "kind": "open_file", "path": "README.md" },
                  { "type": "perga:intent", "kind": "open_session", "sessionId": "ses_example" }
                ],
                "hostToWidget": [
                  { "type": "perga:theme", "scheme": "light", "tokens": { "bg": "#f4f2ec", "paper": "#fdfcfa", "text": "#1e2026" } },
                  { "type": "perga:data", "data": "Value resolved from the widget binding" }
                ]
              }
            }
          }
        }
        """;

    private sealed record ReportOutlineBlock(
        string Id,
        int Rev,
        ReportBlockKind Kind,
        string? SectionH1);

    private sealed record McpReportReadResponse(
        int DocRev,
        string Summary,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<string>? Sections,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RenderedMarkdown,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ReportBlock>? Blocks,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ReportOutlineBlock>? OutlineBlocks,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<McpReportTaskSummary>? Tasks,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ReadAnchor? Anchor,
        IReadOnlyList<ReportDiagnosticDto> Diagnostics,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonElement? BlockContract,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonElement? Data = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonElement? Computed = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonElement? Refs = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ComputeRev = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? DataRev = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TrackId = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? ReadOnly = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? PinnedMarkdown = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] int PinnedRev = 0);

    private sealed record McpReportCommitReceipt(
        int DocRev,
        string Summary,
        ReadAnchor Anchor,
        IReadOnlyList<BlockChangeRecord> Changes,
        IReadOnlyList<ReportDiagnosticDto> Diagnostics,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? RenderedMarkdown,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<ReportBlock>? Blocks);

    private sealed record McpReportTaskSummary(
        string Id,
        string TaskKey,
        string Kind,
        string? Title,
        TaskRunStatus Status,
        FlowOutcome Outcome,
        string? OutcomeSummary,
        int RunCount,
        string? SessionId,
        IReadOnlyList<string>? DependsOn);
}
