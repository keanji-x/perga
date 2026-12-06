using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Contracts;

namespace Perga.PolicyVm;

/// <summary>
/// Single authoritative validator for <c>perga-block widget</c> payloads and template references,
/// shared by compile-time validation (PolicyVm) and runtime report commits/reads (Kernel).
/// </summary>
public static partial class WidgetPayloadValidator
{
    public const double MinHeightPixels = 48;
    public const double MaxHeightPixels = 2400;
    public const int MaxTextRunes = 2048;

    private const int MaxInlineDataBytes = 32 * 1024;

    public static bool TryValidatePayload(
        JsonElement? payload, out string use, out string view, out string error)
    {
        try
        {
            return TryValidatePayloadCore(payload, out use, out view, out error);
        }
        catch (InvalidOperationException)
        {
            // JsonElement decodes string values and property names lazily.
            use = view = string.Empty;
            error = "Widget payload must contain valid JSON strings.";
            return false;
        }
    }

    private static bool TryValidatePayloadCore(
        JsonElement? payload, out string use, out string view, out string error)
    {
        use = string.Empty;
        view = string.Empty;
        error = "Expected a JSON object with a non-empty 'use' string.";
        if (payload is not { ValueKind: JsonValueKind.Object } obj || !TryReadIdentifier(obj, "use", out use))
        {
            return false;
        }

        error = "Invalid 'use'. Use builtin:flow, builtin:list, builtin:table, builtin:metrics, builtin:scale, or ./widgets/*.html.";
        if (use is not ("builtin:flow" or "builtin:memory") && !SupportsInlineData(use) && !IsHtmlAssetPath(use))
        {
            return false;
        }

        var declarative = obj.TryGetProperty("from", out var from);
        if (declarative)
        {
            error = "Only builtin:table supports 'from', and 'from' cannot be combined with 'view' or 'data'.";
            if (use != "builtin:table" || obj.TryGetProperty("view", out _) || obj.TryGetProperty("data", out _))
                return false;
            if (!ValidateTable(obj, from, out error))
                return false;
        }
        else if (!TryValidateBinding(obj, use, out view, out error))
        {
            return false;
        }

        error = $"'height' must be a number between {MinHeightPixels} and {MaxHeightPixels} pixels.";
        if (obj.TryGetProperty("height", out var height) && height.ValueKind != JsonValueKind.Null &&
            (height.ValueKind != JsonValueKind.Number || !height.TryGetDouble(out var pixels) ||
             double.IsNaN(pixels) || double.IsInfinity(pixels) || pixels < MinHeightPixels || pixels > MaxHeightPixels))
        {
            return false;
        }

        error = "'chrome' must be 'seamless' or 'framed'.";
        if (obj.TryGetProperty("chrome", out var chrome) &&
            (chrome.ValueKind != JsonValueKind.String || chrome.GetString() is not ("seamless" or "framed")))
        {
            return false;
        }

        error = $"'title' must be a string of at most {MaxTextRunes} characters.";
        if (obj.TryGetProperty("title", out var title) && title.ValueKind != JsonValueKind.Null &&
            (title.ValueKind != JsonValueKind.String || !FitsTextLimit(title.GetString()!)))
        {
            return false;
        }

        error = "Widget payload contains an unsupported field.";
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in obj.EnumerateObject())
        {
            if ((property.Name is not ("use" or "view" or "data" or "height" or "chrome" or "title") &&
                 !(declarative && property.Name is ("from" or "columns" or "summary"))) ||
                !seen.Add(property.Name))
            {
                return false;
            }
        }

        error = string.Empty;
        return true;
    }

    public static IReadOnlyList<(string Code, string Message)> ValidateReferences(
        string use,
        string view,
        IReadOnlyCollection<string>? declaredViews,
        IReadOnlySet<string>? widgetAssets)
    {
        // A validated inline or declarative payload returns an empty view instead of a template identifier.
        if (view.Length == 0 && SupportsInlineData(use))
            return [];

        if (string.Equals(use, "builtin:flow", StringComparison.Ordinal))
        {
            return string.Equals(view, "flow", StringComparison.Ordinal)
                ? []
                : [("unknown_widget_view", "builtin:flow requires view 'flow'.")];
        }

        var issues = new List<(string Code, string Message)>(2);
        if (declaredViews is null || !declaredViews.Contains(view, StringComparer.Ordinal))
        {
            issues.Add(("unknown_widget_view", $"View '{view}' is not declared in the active template."));
        }

        if (use.StartsWith("./widgets/", StringComparison.Ordinal) &&
            widgetAssets?.Contains(use) != true)
        {
            issues.Add(("missing_widget_asset", $"Widget asset '{use}' is missing from the active template."));
        }

        return issues;
    }

    private static bool SupportsInlineData(string use) =>
        use is "builtin:metrics" or "builtin:scale" or "builtin:table" or "builtin:list";

    private static bool TryValidateBinding(JsonElement obj, string use, out string view, out string error)
    {
        view = string.Empty;
        if (!obj.TryGetProperty("data", out var data))
        {
            error = "Expected a non-empty 'view' string of at most 2048 characters.";
            if (!TryReadIdentifier(obj, "view", out view))
                return false;

            if (use == "builtin:memory")
            {
                error = "builtin:memory requires view 'pinned' or 'topics'.";
                return view is "pinned" or "topics";
            }

            error = "builtin:flow requires view 'flow'.";
            return use != "builtin:flow" || view == "flow";
        }

        error = SupportsInlineData(use)
            ? "Provide exactly one of 'view' or 'data'."
            : $"'{use}' requires 'view' and does not support 'data'.";
        if (!SupportsInlineData(use) || obj.TryGetProperty("view", out _))
            return false;

        error = $"'data' must be a JSON object of at most {MaxInlineDataBytes} UTF-8 bytes.";
        if (data.ValueKind != JsonValueKind.Object)
            return false;

        try
        {
            // Measure a stable compact encoding across authoring and persisted reads.
            if (JsonSerializer.SerializeToUtf8Bytes(data).Length > MaxInlineDataBytes)
                return false;
        }
        catch (JsonException)
        {
            error = "'data' must be valid serializable JSON.";
            return false;
        }

        error = $"Invalid 'data' for {use}. Call report_read(includeContract: true) for the schema.";
        return InlineWidgetDataValidator.IsValid(use, data);
    }

    private static bool ValidateTable(JsonElement obj, JsonElement from, out string error)
    {
        error = "'from' must be a safe val:, data:, or ref: path of at most 256 characters.";
        if (!IsBindingPath(from))
            return false;

        error = "'columns' must contain 1 to 12 columns.";
        if (!obj.TryGetProperty("columns", out var columns) || columns.ValueKind != JsonValueKind.Array ||
            columns.GetArrayLength() is < 1 or > 12)
            return false;

        var keys = new HashSet<string>(StringComparer.Ordinal);
        error = "Each column requires a unique safe 'key', a 'label', and valid display options.";
        foreach (var col in columns.EnumerateArray())
        {
            if (col.ValueKind != JsonValueKind.Object ||
                !TryReadIdentifier(col, "key", out var key) || key.Length > 64 ||
                key is "__proto__" or "constructor" or "prototype" || !keys.Add(key) ||
                !col.TryGetProperty("label", out var label) || label.ValueKind != JsonValueKind.String ||
                label.GetString() is not { Length: > 0 } labelText || !FitsTextLimit(labelText) ||
                !ValidateOptionalString(col, "align", value => value is "left" or "right" or "center") ||
                !ValidateDisplayOptions(col) ||
                col.EnumerateObject().Any(p => p.Name == "markdown"
                    ? p.Value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
                    : p.Name is not ("key" or "label" or "align" or "format" or "sign" or "tone")))
                return false;
        }

        if (obj.TryGetProperty("summary", out var summary))
        {
            error = "'summary' must map declared column keys to text or a valid binding.";
            if (summary.ValueKind != JsonValueKind.Object)
                return false;
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var cell in summary.EnumerateObject())
            {
                if (!keys.Contains(cell.Name) || !seen.Add(cell.Name))
                    return false;
                if (cell.Value.ValueKind == JsonValueKind.String)
                {
                    if (!FitsTextLimit(cell.Value.GetString()!))
                        return false;
                    continue;
                }
                if (cell.Value.ValueKind != JsonValueKind.Object ||
                    !cell.Value.TryGetProperty("from", out var binding) || !IsBindingPath(binding) ||
                    !ValidateDisplayOptions(cell.Value) ||
                    cell.Value.EnumerateObject().Any(p => p.Name is not ("from" or "format" or "sign" or "tone")))
                    return false;
            }
        }

        error = string.Empty;
        return true;
    }

    private static bool IsBindingPath(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String)
            return false;
        var path = value.GetString()!;
        var colon = path.IndexOf(':');
        return colon >= 0 && path[..colon] is ("val" or "data" or "ref") &&
            DataPath.TryParseReadablePath(path[(colon + 1)..], out _);
    }

    private static bool ValidateDisplayOptions(JsonElement obj) =>
        ValidateOptionalString(obj, "format", value => IsValidLiveValueDisplayOption("format", value)) &&
        ValidateOptionalString(obj, "sign", value => IsValidLiveValueDisplayOption("sign", value)) &&
        ValidateOptionalString(obj, "tone", value => IsValidLiveValueDisplayOption("tone", value));

    public static bool IsValidLiveValueDisplayOption(string name, string value) => name switch
    {
        "format" => FormatPattern().IsMatch(value),
        "sign" => value is "auto" or "always",
        "tone" => value is "sign" or "neutral" or "good" or "warn" or "bad" or "accent",
        _ => false
    };

    private static bool ValidateOptionalString(JsonElement obj, string key, Func<string, bool> predicate) =>
        !obj.TryGetProperty(key, out var value) ||
        (value.ValueKind == JsonValueKind.String && predicate(value.GetString()!));

    [GeneratedRegex(@"\A(?:currency:[A-Z]{3}|percent|number)(?::[0-6])?\z", RegexOptions.CultureInvariant)]
    private static partial Regex FormatPattern();
    private static bool TryReadIdentifier(JsonElement obj, string key, out string value)
    {
        value = obj.TryGetProperty(key, out var element) && element.ValueKind == JsonValueKind.String
            ? element.GetString() ?? string.Empty
            : string.Empty;
        return !string.IsNullOrWhiteSpace(value) && FitsTextLimit(value);
    }

    private static bool FitsTextLimit(string value) => value.EnumerateRunes().Take(MaxTextRunes + 1).Count() <= MaxTextRunes;

    private static bool IsHtmlAssetPath(string use) =>
        use.StartsWith("./widgets/", StringComparison.Ordinal) &&
        use.EndsWith(".html", StringComparison.OrdinalIgnoreCase) &&
        !use.Contains('\\') && !use.Contains(':') && !use.Contains('\0') &&
        use[2..].Split('/').All(static part => part is not ("" or "." or ".."));
}
