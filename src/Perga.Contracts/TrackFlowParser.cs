using System.Text.Json;

namespace Perga.Contracts;

/// <summary>
/// Strict parser for `flow.json` against `docs/schemas/flow.v1.schema.json`.
/// Emits Rust-style actionable diagnostics with exact JSON paths and concrete suggestions.
/// </summary>
public static class TrackFlowParser
{
    private static readonly HashSet<string> RootProperties = new(StringComparer.Ordinal)
    {
        "$schema", "rev", "nodes"
    };

    private static readonly HashSet<string> NodeProperties = new(StringComparer.Ordinal)
    {
        "id", "title", "source", "when", "do", "canceled"
    };

    private static readonly HashSet<string> WhenProperties = new(StringComparer.Ordinal)
    {
        "after", "on", "cron", "tz", "maxOccurrences", "at"
    };

    private static readonly HashSet<string> DoProperties = new(StringComparer.Ordinal)
    {
        "kind", "session", "role", "access", "provider", "model", "gate",
        "prompt", "acceptance", "cmd", "prChecks", "repo", "headSha", "interval", "timeout", "repeat", "reasoningEffort", "permissionMode", "into"
    };

    private static readonly HashSet<string> TrackDoProperties = new(StringComparer.Ordinal)
    {
        "kind", "prompt", "title", "area", "template", "templateInputs", "cwd", "workspaceDriver",
        "executionTargetId", "provider", "model", "reasoningEffort", "permissionMode"
    };

    private static readonly HashSet<string> CompactDoProperties = new(StringComparer.Ordinal)
    {
        "kind", "trackId", "minIdle", "minContextUsageRatio"
    };

    private static readonly HashSet<string> MailDoProperties = new(StringComparer.Ordinal)
    {
        "kind", "toTrackId", "summary", "body"
    };

    private static readonly HashSet<string> AllowedSources = new(StringComparer.Ordinal)
    {
        "agent", "user", "template"
    };

    private static readonly HashSet<string> AllowedOutcomeConditions = new(StringComparer.Ordinal)
    {
        "ok", "attention", "blocked", "any"
    };

    private static readonly HashSet<string> AllowedDoKinds = new(StringComparer.Ordinal)
    {
        "run", "wake", "watch", "track", "compact", "mail"
    };

    public static (FlowSpecDto? Spec, IReadOnlyList<FlowValidationErrorDto> Errors) Parse(string rawJson)
    {
        var errors = new List<FlowValidationErrorDto>();
        if (string.IsNullOrWhiteSpace(rawJson))
        {
            errors.Add(new FlowValidationErrorDto(
                "$",
                "flow.json is empty.",
                """Initialize flow.json with {"rev": 0, "nodes": []}."""));
            return (null, errors);
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(rawJson, new JsonDocumentOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow
            });
        }
        catch (JsonException ex)
        {
            errors.Add(new FlowValidationErrorDto(
                "$",
                $"Invalid JSON syntax in flow.json: {ex.Message}",
                "Fix the JSON syntax error (no trailing commas or comments) and retry flow_commit(dryRun: true)."));
            return (null, errors);
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                errors.Add(new FlowValidationErrorDto(
                    "$",
                    "flow.json root must be a JSON object.",
                    """Use {"rev": 0, "nodes": [...]}."""));
                return (null, errors);
            }

            foreach (var prop in root.EnumerateObject())
            {
                if (!RootProperties.Contains(prop.Name))
                {
                    errors.Add(new FlowValidationErrorDto(
                        $"$.{prop.Name}",
                        $"Unknown top-level field '{prop.Name}'.",
                        "Allowed top-level fields: $schema, rev, nodes."));
                }
            }

            string? schema = null;
            if (root.TryGetProperty("$schema", out var schemaEl))
            {
                if (schemaEl.ValueKind == JsonValueKind.String)
                {
                    schema = schemaEl.GetString();
                }
                else if (schemaEl.ValueKind != JsonValueKind.Null)
                {
                    errors.Add(new FlowValidationErrorDto("$.$schema", "'$schema' must be a string."));
                }
            }

            long rev = 0;
            if (!root.TryGetProperty("rev", out var revEl))
            {
                errors.Add(new FlowValidationErrorDto(
                    "$.rev",
                    "Missing required integer field 'rev'.",
                    "Include the current track flowRev (e.g. \"rev\": 0) without modifying it; flow_commit advances it."));
            }
            else if (revEl.ValueKind != JsonValueKind.Number || !revEl.TryGetInt64(out rev) || rev < 0)
            {
                errors.Add(new FlowValidationErrorDto(
                    "$.rev",
                    "'rev' must be a non-negative integer.",
                    "Set \"rev\" to the current track flowRev integer."));
            }

            var nodes = new List<FlowNodeSpecDto>();
            if (!root.TryGetProperty("nodes", out var nodesEl))
            {
                errors.Add(new FlowValidationErrorDto(
                    "$.nodes",
                    "Missing required array field 'nodes'.",
                    "Add \"nodes\": [] at the root of flow.json."));
            }
            else if (nodesEl.ValueKind != JsonValueKind.Array)
            {
                errors.Add(new FlowValidationErrorDto(
                    "$.nodes",
                    "'nodes' must be an array of flow nodes.",
                    "Replace 'nodes' with a JSON array: \"nodes\": [ ... ]."));
            }
            else
            {
                var seenIds = new HashSet<string>(StringComparer.Ordinal);
                var idx = 0;
                foreach (var nodeEl in nodesEl.EnumerateArray())
                {
                    var node = ParseNode(nodeEl, $"$.nodes[{idx}]", errors, seenIds);
                    if (node is not null)
                    {
                        nodes.Add(node);
                    }

                    idx++;
                }
            }

            if (errors.Count > 0)
            {
                return (null, errors);
            }

            return (new FlowSpecDto(rev, nodes, schema), errors);
        }
    }

    public static FlowSpecDto ParsePersisted(string? flowSpecJson, long flowRev)
    {
        var (spec, errors) = Parse(flowSpecJson ?? FlowSyntax.DefaultFlowSpecJson);
        if (spec is null || errors.Count > 0 || spec.Rev != flowRev)
            throw new InvalidOperationException("The stored Track Flow specification and revision are inconsistent.");
        return spec;
    }

    public static FlowNodeSpecDto? ParseNode(
        JsonElement nodeEl,
        string path,
        List<FlowValidationErrorDto> errors,
        HashSet<string>? seenIds = null)
    {
        if (nodeEl.ValueKind != JsonValueKind.Object)
        {
            errors.Add(new FlowValidationErrorDto(path, "Each node must be a JSON object."));
            return null;
        }

        foreach (var prop in nodeEl.EnumerateObject())
        {
            if (!NodeProperties.Contains(prop.Name))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.{prop.Name}",
                    $"Unknown field '{prop.Name}' on flow node.",
                    SuggestNodeFieldFix(prop.Name)));
            }
        }

        var id = ReadOptionalString(nodeEl, "id", $"{path}.id", errors);
        if (string.IsNullOrWhiteSpace(id))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.id",
                "Node is missing required 'id' field.",
                "Add a lowercase slug id like \"id\": \"fix-r2\"."));
        }
        else if (!FlowSyntax.NodeIdRegex().IsMatch(id))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.id",
                $"Node id '{id}' does not match pattern '^[a-z0-9][a-z0-9._:-]{{0,63}}$'.",
                "Use lowercase ASCII letters, digits, '.', '_', ':', or '-', starting with a letter or digit."));
            id = null;
        }
        else if (seenIds is not null && !seenIds.Add(id))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.id",
                $"Duplicate node id '{id}'.",
                "Give each node in flow.json a unique id."));
        }

        var title = ReadOptionalString(nodeEl, "title", $"{path}.title", errors);
        var source = ReadOptionalString(nodeEl, "source", $"{path}.source", errors) ?? "agent";
        if (!AllowedSources.Contains(source))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.source",
                $"Invalid source '{source}'.",
                "Use one of: \"agent\", \"user\", \"template\"."));
        }

        var canceled = false;
        if (nodeEl.TryGetProperty("canceled", out var canceledEl))
        {
            if (canceledEl.ValueKind is JsonValueKind.True or JsonValueKind.False)
            {
                canceled = canceledEl.GetBoolean();
            }
            else
            {
                errors.Add(new FlowValidationErrorDto($"{path}.canceled", "'canceled' must be a boolean."));
            }
        }

        FlowWhenSpecDto? when = null;
        if (nodeEl.TryGetProperty("when", out var whenEl) && whenEl.ValueKind != JsonValueKind.Null)
        {
            when = ParseWhen(whenEl, $"{path}.when", errors);
        }

        FlowDoSpecDto? doSpec = null;
        if (!nodeEl.TryGetProperty("do", out var doEl) || doEl.ValueKind == JsonValueKind.Null)
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.do",
                "Node is missing required 'do' object.",
                """Add "do": { "kind": "run" | "wake" | "watch" | "track" | "compact" | "mail", ... }."""));
        }
        else
        {
            doSpec = ParseDo(doEl, $"{path}.do", errors);
        }

        if (string.IsNullOrWhiteSpace(id) || doSpec is null)
        {
            return null;
        }

        return new FlowNodeSpecDto(id, doSpec, title, source, when, canceled);
    }

    private static FlowWhenSpecDto? ParseWhen(JsonElement whenEl, string path, List<FlowValidationErrorDto> errors)
    {
        if (whenEl.ValueKind != JsonValueKind.Object)
        {
            errors.Add(new FlowValidationErrorDto(path, "'when' must be a JSON object."));
            return null;
        }

        foreach (var prop in whenEl.EnumerateObject())
        {
            if (!WhenProperties.Contains(prop.Name))
            {
                var suggestion = prop.Name.Equals("dependsOn", StringComparison.OrdinalIgnoreCase) ||
                                 prop.Name.Equals("depends_on", StringComparison.OrdinalIgnoreCase)
                    ? """Use "when": { "after": [...] }."""
                    : "Allowed 'when' fields: after, on, cron, tz, maxOccurrences, at.";
                errors.Add(new FlowValidationErrorDto($"{path}.{prop.Name}", $"Unknown field '{prop.Name}' in 'when'.", suggestion));
            }
        }

        var hasAfter = whenEl.TryGetProperty("after", out var afterEl) && afterEl.ValueKind != JsonValueKind.Null;
        var hasCron = whenEl.TryGetProperty("cron", out var cronEl) && cronEl.ValueKind != JsonValueKind.Null;
        var hasAt = whenEl.TryGetProperty("at", out var atEl) && atEl.ValueKind != JsonValueKind.Null;

        var modeCount = (hasAfter ? 1 : 0) + (hasCron ? 1 : 0) + (hasAt ? 1 : 0);
        if (modeCount > 1)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "'when' must specify at most one trigger mode: 'after', 'cron', or 'at'.",
                "Keep only one of 'after', 'cron', or 'at' on this node."));
        }
        else if (modeCount == 0 && whenEl.EnumerateObject().Any())
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "'when' object must declare one of 'after', 'cron', or 'at' (or omit 'when' to run immediately).",
                "Omit 'when' to run once immediately on flow_commit, or specify 'after', 'cron', or 'at'."));
        }

        var defaultOn = ReadOptionalString(whenEl, "on", $"{path}.on", errors);
        if (defaultOn is not null)
        {
            if (!AllowedOutcomeConditions.Contains(defaultOn))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.on",
                    $"Invalid outcome condition '{defaultOn}'.",
                    "Use one of: \"ok\", \"attention\", \"blocked\", \"any\"."));
            }

            if (!hasAfter)
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.on",
                    "'when.on' can only be used together with 'when.after'.",
                    "Remove 'on' or add 'after': [\"upstream-node\"]."));
            }
        }

        List<FlowAfterRefDto>? afterList = null;
        if (hasAfter)
        {
            if (afterEl.ValueKind != JsonValueKind.Array || afterEl.GetArrayLength() == 0)
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.after",
                    "'when.after' must be a non-empty array of node ids or { node, on } objects.",
                    """Example: "after": ["build"] or "after": [{"node": "wait-ci", "on": "attention"}]."""));
            }
            else
            {
                afterList = [];
                var effectiveDefaultOn = defaultOn ?? "ok";
                var aIdx = 0;
                foreach (var entry in afterEl.EnumerateArray())
                {
                    var entryPath = $"{path}.after[{aIdx}]";
                    if (entry.ValueKind == JsonValueKind.String)
                    {
                        var depId = entry.GetString() ?? string.Empty;
                        if (!FlowSyntax.NodeIdRegex().IsMatch(depId))
                        {
                            errors.Add(new FlowValidationErrorDto(entryPath, $"Invalid upstream node id '{depId}'."));
                        }
                        else
                        {
                            afterList.Add(new FlowAfterRefDto(depId, effectiveDefaultOn));
                        }
                    }
                    else if (entry.ValueKind == JsonValueKind.Object)
                    {
                        foreach (var p in entry.EnumerateObject())
                        {
                            if (p.Name is not ("node" or "on"))
                            {
                                errors.Add(new FlowValidationErrorDto(
                                    $"{entryPath}.{p.Name}",
                                    $"Unknown field '{p.Name}' in after entry.",
                                    """Allowed fields: "node", "on"."""));
                            }
                        }

                        var depId = ReadOptionalString(entry, "node", $"{entryPath}.node", errors);
                        var depOn = ReadOptionalString(entry, "on", $"{entryPath}.on", errors) ?? effectiveDefaultOn;
                        if (string.IsNullOrWhiteSpace(depId) || !FlowSyntax.NodeIdRegex().IsMatch(depId))
                        {
                            errors.Add(new FlowValidationErrorDto($"{entryPath}.node", "after entry requires a valid 'node' id."));
                        }
                        else if (!AllowedOutcomeConditions.Contains(depOn))
                        {
                            errors.Add(new FlowValidationErrorDto(
                                $"{entryPath}.on",
                                $"Invalid outcome condition '{depOn}'.",
                                "Use one of: \"ok\", \"attention\", \"blocked\", \"any\"."));
                        }
                        else
                        {
                            afterList.Add(new FlowAfterRefDto(depId, depOn));
                        }
                    }
                    else
                    {
                        errors.Add(new FlowValidationErrorDto(
                            entryPath,
                            "Each 'when.after' entry must be a string node id or an object { node, on? }."));
                    }

                    aIdx++;
                }
            }
        }

        string? cron = null;
        if (hasCron)
        {
            if (cronEl.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(cronEl.GetString()) || cronEl.GetString()!.Trim().Length < 5)
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.cron",
                    "'when.cron' must be a non-empty 5-field cron expression.",
                    """Example: "cron": "0 9 * * *" """));
            }
            else
            {
                cron = cronEl.GetString()!.Trim();
            }
        }

        var tz = ReadOptionalString(whenEl, "tz", $"{path}.tz", errors);
        if (tz is not null && !hasCron)
        {
            errors.Add(new FlowValidationErrorDto($"{path}.tz", "'when.tz' is only valid with 'when.cron'."));
        }

        int? maxOccurrences = null;
        if (whenEl.TryGetProperty("maxOccurrences", out var maxEl) && maxEl.ValueKind != JsonValueKind.Null)
        {
            if (maxEl.ValueKind != JsonValueKind.Number || !maxEl.TryGetInt32(out var maxVal) || maxVal < 1)
            {
                errors.Add(new FlowValidationErrorDto($"{path}.maxOccurrences", "'when.maxOccurrences' must be an integer >= 1."));
            }
            else if (!hasCron)
            {
                errors.Add(new FlowValidationErrorDto($"{path}.maxOccurrences", "'when.maxOccurrences' is only valid with 'when.cron'."));
            }
            else
            {
                maxOccurrences = maxVal;
            }
        }

        string? at = null;
        if (hasAt)
        {
            if (atEl.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(atEl.GetString()))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.at",
                    "'when.at' must be a non-empty ISO-8601 timestamp string.",
                    """Example: "at": "2026-12-01T09:00:00Z"."""));
            }
            else
            {
                at = atEl.GetString()!.Trim();
            }
        }

        if (modeCount == 0)
        {
            return null;
        }

        return new FlowWhenSpecDto(afterList, defaultOn, cron, tz, maxOccurrences, at);
    }

    private static FlowDoSpecDto? ParseDo(JsonElement doEl, string path, List<FlowValidationErrorDto> errors)
    {
        if (doEl.ValueKind != JsonValueKind.Object)
        {
            errors.Add(new FlowValidationErrorDto(path, "'do' must be a JSON object."));
            return null;
        }

        var kind = ReadOptionalString(doEl, "kind", $"{path}.kind", errors);
        var allowedProperties = kind switch
        {
            "track" => TrackDoProperties,
            "compact" => CompactDoProperties,
            "mail" => MailDoProperties,
            _ => DoProperties
        };
        foreach (var prop in doEl.EnumerateObject())
        {
            if (!allowedProperties.Contains(prop.Name))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.{prop.Name}",
                    $"Unknown field '{prop.Name}' in 'do'.",
                    $"Allowed 'do' fields: {string.Join(", ", allowedProperties)}."));
            }
        }

        if (string.IsNullOrWhiteSpace(kind) || !AllowedDoKinds.Contains(kind))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.kind",
                $"Invalid or missing 'do.kind' ('{kind ?? ""}').",
                """Set "do": { "kind": "run" | "wake" | "watch" | "track" | "compact" | "mail", ... }."""));
            return null;
        }

        if (kind == "track")
            return ParseTrackDo(doEl, path, errors);
        if (kind == "compact")
            return ParseCompactDo(doEl, path, errors);
        if (kind == "mail")
            return ParseMailDo(doEl, path, errors);

        var session = ReadOptionalString(doEl, "session", $"{path}.session", errors);
        var role = ReadOptionalString(doEl, "role", $"{path}.role", errors);
        var access = ReadOptionalString(doEl, "access", $"{path}.access", errors);
        var provider = ReadOptionalString(doEl, "provider", $"{path}.provider", errors);
        var model = ReadOptionalString(doEl, "model", $"{path}.model", errors);
        var gate = ReadOptionalString(doEl, "gate", $"{path}.gate", errors);
        var prompt = ReadOptionalString(doEl, "prompt", $"{path}.prompt", errors);
        var acceptance = ReadOptionalString(doEl, "acceptance", $"{path}.acceptance", errors);
        var cmd = ReadOptionalString(doEl, "cmd", $"{path}.cmd", errors);
        var repo = ReadOptionalString(doEl, "repo", $"{path}.repo", errors);
        var headSha = ReadOptionalString(doEl, "headSha", $"{path}.headSha", errors);
        var interval = ReadOptionalString(doEl, "interval", $"{path}.interval", errors);
        var timeout = ReadOptionalString(doEl, "timeout", $"{path}.timeout", errors);
        var effort = ReadOptionalString(doEl, "reasoningEffort", $"{path}.reasoningEffort", errors, allowNull: false)?.Trim();
        var permissionMode = ReadOptionalString(doEl, "permissionMode", $"{path}.permissionMode", errors, allowNull: false)?.Trim();

        bool? repeat = null;
        if (doEl.TryGetProperty("repeat", out var repeatEl))
        {
            if (repeatEl.ValueKind is JsonValueKind.True or JsonValueKind.False)
                repeat = repeatEl.GetBoolean();
            else
                errors.Add(new($"{path}.repeat", "'repeat' must be a boolean."));
        }

        int? prChecks = null;
        if (doEl.TryGetProperty("prChecks", out var prEl) && prEl.ValueKind != JsonValueKind.Null)
        {
            if (prEl.ValueKind != JsonValueKind.Number || !prEl.TryGetInt32(out var prNum) || prNum < 1)
            {
                errors.Add(new FlowValidationErrorDto($"{path}.prChecks", "'do.prChecks' must be a positive integer PR number."));
            }
            else
            {
                prChecks = prNum;
            }
        }

        if (access is not null and not ("read_only" or "read_write"))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.access",
                $"Invalid access mode '{access}'.",
                """Use "read_only" or "read_write"."""));
        }

        FlowDataIntoSpecDto? into = null;
        if (doEl.TryGetProperty("into", out var intoEl))
        {
            if (intoEl.ValueKind != JsonValueKind.Object)
                errors.Add(new($"{path}.into", "'into' must be a JSON object."));
            else
            {
                foreach (var prop in intoEl.EnumerateObject())
                    if (prop.Name is not ("path" or "mode"))
                        errors.Add(new($"{path}.into.{prop.Name}", $"Unknown field '{prop.Name}' in 'into'."));
                into = new(
                    ReadOptionalString(intoEl, "path", $"{path}.into.path", errors),
                    ReadOptionalString(intoEl, "mode", $"{path}.into.mode", errors, allowNull: false) ?? "merge");
            }
        }

        var action = new FlowDoSpecDto(kind, session, role, access, provider, model, gate, prompt,
            acceptance, cmd, prChecks, repo, headSha, interval, timeout, repeat, effort, permissionMode, Into: into);
        FlowSyntax.ValidateActionOptions(action, path, errors);
        switch (kind)
        {
            case "run":
                ValidateRunDo(path, session, role, provider, model, prompt, cmd, prChecks, repo, headSha, interval, timeout, errors);
                break;
            case "wake":
                ValidateWakeDo(path, session, role, access, provider, model, gate, prompt, acceptance, cmd, prChecks, repo, headSha, interval, timeout, errors);
                break;
            case "watch":
                ValidateWatchDo(path, session, role, access, provider, model, gate, prompt, acceptance, cmd, prChecks, repo, headSha, interval, timeout, errors);
                break;
        }

        return repeat == false ? action with { Repeat = null } : action;
    }

    private static FlowDoSpecDto ParseTrackDo(JsonElement doEl, string path, List<FlowValidationErrorDto> errors)
    {
        string? ReadString(string name) =>
            ReadOptionalString(doEl, name, $"{path}.{name}", errors, allowNull: false);

        var action = new FlowDoSpecDto(
            "track",
            Provider: ReadString("provider"),
            Model: ReadString("model"),
            Prompt: ReadOptionalString(doEl, "prompt", $"{path}.prompt", errors),
            ReasoningEffort: ReadString("reasoningEffort")?.Trim(),
            PermissionMode: ReadString("permissionMode")?.Trim(),
            Title: ReadString("title"),
            Area: ReadString("area"),
            Template: ReadString("template"),
            TemplateInputs: doEl.TryGetProperty("templateInputs", out var inputs) ? inputs.Clone() : null,
            Cwd: ReadString("cwd"),
            WorkspaceDriver: ReadString("workspaceDriver"),
            ExecutionTargetId: ReadString("executionTargetId"));
        FlowSyntax.ValidateActionOptions(action, path, errors);
        return action;
    }

    private static FlowDoSpecDto ParseCompactDo(JsonElement doEl, string path, List<FlowValidationErrorDto> errors)
    {
        var trackId = ReadOptionalString(doEl, "trackId", $"{path}.trackId", errors, allowNull: false)?.Trim();
        var minIdle = ReadOptionalString(doEl, "minIdle", $"{path}.minIdle", errors, allowNull: false)?.Trim();
        double? minContextUsageRatio = null;
        if (doEl.TryGetProperty("minContextUsageRatio", out var ratioEl))
        {
            if (ratioEl.ValueKind != JsonValueKind.Number || !ratioEl.TryGetDouble(out var parsed))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.minContextUsageRatio",
                    "'minContextUsageRatio' must be a number in (0, 1].",
                    "Use a ratio in (0, 1], such as 0.7 for 70%."));
            }
            else
            {
                minContextUsageRatio = parsed;
            }
        }

        var action = new FlowDoSpecDto(
            "compact",
            TrackId: trackId,
            MinIdle: minIdle,
            MinContextUsageRatio: minContextUsageRatio);
        FlowSyntax.ValidateActionOptions(action, path, errors);
        return action;
    }

    private static FlowDoSpecDto ParseMailDo(JsonElement doEl, string path, List<FlowValidationErrorDto> errors)
    {
        var toTrackId = ReadOptionalString(doEl, "toTrackId", $"{path}.toTrackId", errors, allowNull: false)?.Trim();
        var summary = ReadOptionalString(doEl, "summary", $"{path}.summary", errors, allowNull: false);
        var body = ReadOptionalString(doEl, "body", $"{path}.body", errors, allowNull: false);

        var action = new FlowDoSpecDto(
            "mail",
            ToTrackId: toTrackId,
            Summary: summary,
            Body: body);
        FlowSyntax.ValidateActionOptions(action, path, errors);
        return action;
    }

    private static void ValidateRunDo(
        string path, string? session, string? role, string? provider, string? model, string? prompt, string? cmd,
        int? prChecks, string? repo, string? headSha, string? interval, string? timeout,
        List<FlowValidationErrorDto> errors)
    {
        if (prChecks.HasValue || repo is not null || headSha is not null || interval is not null || timeout is not null)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "'prChecks', 'repo', 'headSha', 'interval', and 'timeout' are only valid for kind='watch'.",
                """Use "kind": "watch" for external probes or remove watch-only fields."""));
        }

        var hasCmd = !string.IsNullOrWhiteSpace(cmd);
        var hasPrompt = !string.IsNullOrWhiteSpace(prompt);
        if (hasCmd && hasPrompt)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "kind='run' cannot specify both 'cmd' and 'prompt'.",
                "Use 'cmd' for a 0-token shell command OR 'prompt' for an agent session run."));
        }
        else if (!hasCmd && !hasPrompt)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "kind='run' requires either 'prompt' (for a session worker) or 'cmd' (for a 0-token command).",
                """Add "prompt": "..." or "cmd": "..." inside "do"."""));
        }

        if (hasCmd && (session is not null || role is not null || provider is not null || model is not null))
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "0-token 'cmd' runs cannot set 'session', 'role', 'provider', or 'model'.",
                "Remove session/model fields from 'cmd' node or switch to a 'prompt' session run."));
        }

        if (session is not null && !string.Equals(session, "new", StringComparison.Ordinal) &&
            !session.StartsWith("ses_", StringComparison.Ordinal))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.session",
                $"Invalid run session target '{session}'.",
                """Omit 'session', use "new", or pass an existing track session id ('ses_...')."""));
        }
    }

    private static void ValidateWakeDo(
        string path, string? session, string? role, string? access, string? provider, string? model,
        string? gate, string? prompt, string? acceptance, string? cmd, int? prChecks,
        string? repo, string? headSha, string? interval, string? timeout,
        List<FlowValidationErrorDto> errors)
    {
        if (string.IsNullOrWhiteSpace(session) ||
            (!string.Equals(session, "lead", StringComparison.Ordinal) && !session.StartsWith("ses_", StringComparison.Ordinal)))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.session",
                "kind='wake' requires 'session' set to \"lead\" or an existing session id ('ses_...').",
                """Example: "session": "lead"."""));
        }

        if (string.IsNullOrWhiteSpace(prompt))
        {
            errors.Add(new FlowValidationErrorDto(
                $"{path}.prompt",
                "kind='wake' requires a non-empty 'prompt'.",
                """Add "prompt": "..." describing what the awakened session should do."""));
        }

        if (role is not null || access is not null || provider is not null || model is not null ||
            gate is not null || acceptance is not null || cmd is not null ||
            prChecks.HasValue || repo is not null || headSha is not null || interval is not null || timeout is not null)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "kind='wake' only accepts 'kind', 'session', and 'prompt'.",
                "Use kind='run' if you need role/access/model/gate/cmd."));
        }
    }

    private static void ValidateWatchDo(
        string path, string? session, string? role, string? access, string? provider, string? model,
        string? gate, string? prompt, string? acceptance, string? cmd, int? prChecks,
        string? repo, string? headSha, string? interval, string? timeout,
        List<FlowValidationErrorDto> errors)
    {
        if (session is not null || role is not null || access is not null || provider is not null ||
            model is not null || gate is not null || prompt is not null || acceptance is not null)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "kind='watch' is a 0-token probe and cannot set session/prompt/role/access/model/gate fields.",
                "Use 'prChecks' or 'cmd' with optional 'interval' and 'timeout'."));
        }

        var hasPr = prChecks.HasValue;
        var hasCmd = !string.IsNullOrWhiteSpace(cmd);
        if (hasPr == hasCmd)
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "kind='watch' requires exactly one probe: 'prChecks' (PR number) OR 'cmd' (shell command).",
                """Example: "do": { "kind": "watch", "prChecks": 115, "interval": "60s", "timeout": "30m" }."""));
        }

        if (hasCmd && !hasPr && (repo is not null || headSha is not null))
        {
            errors.Add(new FlowValidationErrorDto(
                path,
                "'repo' and 'headSha' are only valid for 'prChecks' watch probes.",
                "Remove 'repo'/'headSha' from a 'cmd' watch or switch to 'prChecks'."));
        }

        var intervalSpan = TimeSpan.FromSeconds(60);
        if (interval is not null)
        {
            if (!FlowSyntax.TryParseDuration(interval, out intervalSpan))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.interval",
                    $"Invalid watch interval '{interval}'.",
                    "Use a duration matching '^[1-9][0-9]*[smh]$' (e.g. '30s', '60s', '2m')."));
            }
            else if (intervalSpan < TimeSpan.FromSeconds(FlowSyntax.MinWatchIntervalSeconds))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.interval",
                    $"Watch interval '{interval}' is shorter than minimum {FlowSyntax.MinWatchIntervalSeconds}s.",
                    "Set 'interval' to at least '5s' (e.g. '30s' or '60s')."));
            }
        }

        if (timeout is not null and not FlowSyntax.NoWatchTimeout)
        {
            if (!FlowSyntax.TryParseDuration(timeout, out var timeoutSpan, allowDays: true))
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.timeout",
                    $"Invalid watch timeout '{timeout}'.",
                    "Use 'never' or a duration in seconds, minutes, hours, or days (e.g. '10m', '2h', '7d')."));
            }
            else if (timeoutSpan < intervalSpan)
            {
                errors.Add(new FlowValidationErrorDto(
                    $"{path}.timeout",
                    $"Watch timeout '{timeout}' must be greater than or equal to interval '{interval ?? FlowSyntax.DefaultWatchInterval}'.",
                    "Increase 'timeout' or decrease 'interval'."));
            }
        }
    }

    private static string? ReadOptionalString(
        JsonElement obj, string name, string path, List<FlowValidationErrorDto> errors, bool allowNull = true)
    {
        if (!obj.TryGetProperty(name, out var el) || (allowNull && el.ValueKind == JsonValueKind.Null))
        {
            return null;
        }

        if (el.ValueKind != JsonValueKind.String)
        {
            errors.Add(new FlowValidationErrorDto(path, $"'{name}' must be a string."));
            return null;
        }

        return el.GetString();
    }

    private static string SuggestNodeFieldFix(string unknownField) => unknownField.ToLowerInvariant() switch
    {
        "dependson" or "depends_on" or "after" or "dependencies" =>
            """Use "when": { "after": [...] }.""",
        "cron" or "at" or "schedule" or "tz" or "timezone" =>
            """Use "when": { "cron": "..." } or "when": { "at": "..." }.""",
        "kind" or "cmd" or "command" or "prompt" or "role" or "access" or "model" or "provider" or "gate" or "session" or "prchecks" or "permissionmode" or "reasoningeffort" or "trackid" or "totrackid" or "minidle" or "mincontextusageratio" or "summary" or "body" =>
            """Move execution fields inside "do": { "kind": "run" | "wake" | "watch" | "track" | "compact" | "mail", ... }.""",
        _ => "Allowed node fields: id, title, source, when, do, canceled."
    };
}
