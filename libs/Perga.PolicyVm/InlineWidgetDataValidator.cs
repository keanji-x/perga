using System.Buffers;
using System.Text;
using System.Text.Json;

namespace Perga.PolicyVm;

internal static class InlineWidgetDataValidator
{
    private readonly record struct Field(string Name, Func<JsonElement, bool> Accepts, bool Required = false);

    private static readonly Func<JsonElement, bool> EditorialText = Text(WidgetPayloadValidator.MaxTextRunes);
    private static readonly Func<JsonElement, bool> NonEmptyTitle = Text(WidgetPayloadValidator.MaxTextRunes, min: 1);
    private static readonly Func<JsonElement, bool> Tone = OneOf("neutral", "good", "warn", "bad", "accent");
    private static readonly Func<JsonElement, bool> ShortText = Text(64);

    private static readonly Func<JsonElement, bool> Metric = Shape(
        new("label", Text(120, min: 1), Required: true),
        new("value", Text(64, min: 1), Required: true),
        new("delta", Nullish(ShortText)),
        new("tone", Nullish(Tone)),
        new("note", Nullish(Text(160))),
        new("sparkline", Nullish(ArrayOf(Finite, 2, 24))));

    private static readonly Func<JsonElement, bool> ScaleCurrent = Shape(
        new("value", Finite, Required: true),
        new("label", Nullish(ShortText)),
        new("display", Nullish(ShortText)));

    private static readonly Func<JsonElement, bool> ScalePoint = Shape(
        new("value", Finite, Required: true),
        new("label", Nullish(ShortText)),
        new("display", Nullish(ShortText)),
        new("emphasis", Nullish(Boolean)),
        new("tone", Nullish(Tone)),
        new("note", Nullish(Text(512))));

    private static readonly Func<JsonElement, bool> Column = Shape(
        new("key", ColumnKey, Required: true),
        new("label", NonEmptyTitle, Required: true),
        new("align", OneOf("left", "right", "center")));

    private static readonly Func<JsonElement, bool> Cell = Shape(
        new("text", EditorialText, Required: true),
        new("tone", Tone),
        new("code", EditorialText),
        new("tag", EditorialText),
        new("check", Boolean),
        new("markdown", Boolean),
        new("meter", Nullish(value => value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) &&
                                      number is >= 0 and <= 1)));

    private static readonly Func<JsonElement, bool> TableShape = Shape(
        new("columns", ArrayOf(Column, 1, 12), Required: true),
        new("rows", ArrayOf(value => value.ValueKind == JsonValueKind.Object, 0, 100), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)));

    private static readonly Func<JsonElement, bool> Check = Shape(
        new("label", NonEmptyTitle, Required: true),
        new("status", OneOf("pass", "running", "fail", "pending"), Required: true),
        new("detail", Nullish(EditorialText)),
        new("command", Nullish(EditorialText)),
        new("output", Nullish(EditorialText)));

    private static readonly Func<JsonElement, bool> ListItem = Shape(
        new("id", value => CodeUnits(value, 120), Required: true),
        new("title", NonEmptyTitle, Required: true),
        new("status", OneOf("done", "running", "pending", "blocked")),
        new("date", Nullish(EditorialText)),
        new("subtitle", Nullish(EditorialText)),
        new("badge", Nullish(EditorialText)),
        new("tone", Nullish(Tone)),
        new("meta", Nullish(EditorialText)),
        new("sessionId", Nullish(value => CodeUnits(value, 160))),
        new("taskKey", Nullish(value => CodeUnits(value, 160))),
        new("group", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)),
        new("bullets", Nullish(ArrayOf(NonEmptyTitle, 0, 12))),
        new("note", Nullish(EditorialText)),
        new("table", Nullish(Table)),
        new("checks", Nullish(ArrayOf(Check, 0, 16))));

    private static readonly Func<JsonElement, bool> Metrics = Shape(
        new("items", ArrayOf(Metric, 1, 6), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)));

    private static readonly Func<JsonElement, bool> Scale = Shape(
        new("points", ArrayOf(ScalePoint, 2, 8), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)),
        new("unit", Nullish(Text(32))),
        new("current", Nullish(ScaleCurrent)));

    private static readonly Func<JsonElement, bool> SankeyNode = Shape(
        new("id", SankeyNodeId, Required: true),
        new("label", Text(120, min: 1), Required: true),
        new("tone", Nullish(Tone)),
        new("emphasis", Nullish(Boolean)),
        new("display", Nullish(ShortText)),
        new("delta", Nullish(ShortText)),
        new("note", Nullish(Text(512))));

    private static readonly Func<JsonElement, bool> SankeyLink = Shape(
        new("source", SankeyNodeId, Required: true),
        new("target", SankeyNodeId, Required: true),
        new("value", SankeyAmount, Required: true),
        new("tone", Nullish(Tone)),
        new("note", Nullish(Text(512))));

    private static readonly Func<JsonElement, bool> SankeyShape = Shape(
        new("nodes", ArrayOf(SankeyNode, 2, 32), Required: true),
        new("links", ArrayOf(SankeyLink, 1, 64), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)),
        new("unit", Nullish(Text(32))),
        new("baseValue", Nullish(SankeyAmount)));

    private static readonly Func<JsonElement, bool> List = Shape(
        new("items", ArrayOf(ListItem, 0, 100), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)),
        new("groups", Nullish(ArrayOf(NonEmptyTitle, 0, 100))));

    internal static bool IsValid(string use, JsonElement data) => use switch
    {
        "builtin:metrics" => Metrics(data),
        "builtin:scale" => Scale(data),
        "builtin:sankey" => Sankey(data),
        "builtin:table" => Table(data),
        "builtin:list" => List(data),
        _ => false
    };

    private static bool Sankey(JsonElement value)
    {
        if (!SankeyShape(value))
            return false;

        var incoming = new Dictionary<string, int>(StringComparer.Ordinal);
        var outgoing = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var node in value.GetProperty("nodes").EnumerateArray())
        {
            var id = node.GetProperty("id").GetString()!;
            if (!incoming.TryAdd(id, 0))
                return false;
            outgoing.Add(id, new(StringComparer.Ordinal));
        }
        foreach (var link in value.GetProperty("links").EnumerateArray())
        {
            var source = link.GetProperty("source").GetString()!;
            var target = link.GetProperty("target").GetString()!;
            if (source == target || !outgoing.TryGetValue(source, out var targets) ||
                !incoming.ContainsKey(target) || !targets.Add(target))
                return false;
            incoming[target]++;
        }

        var ready = new Queue<string>(incoming.Keys.Where(id => incoming[id] == 0));
        var visited = 0;
        while (ready.TryDequeue(out var id))
        {
            visited++;
            foreach (var target in outgoing[id])
                if (--incoming[target] == 0)
                    ready.Enqueue(target);
        }
        return visited == incoming.Count;
    }

    private static bool Table(JsonElement value)
    {
        if (!TableShape(value))
            return false;

        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var column in value.GetProperty("columns").EnumerateArray())
            if (!keys.Add(column.GetProperty("key").GetString()!))
                return false;

        // The table view projects declared columns and ignores other row fields.
        foreach (var row in value.GetProperty("rows").EnumerateArray())
            foreach (var key in keys)
                if (row.TryGetProperty(key, out var cell) && cell.ValueKind != JsonValueKind.Null &&
                    !(cell.ValueKind == JsonValueKind.String ? EditorialText(cell) : Cell(cell)))
                    return false;

        return true;
    }

    private static Func<JsonElement, bool> Shape(params Field[] fields) => value =>
    {
        if (value.ValueKind != JsonValueKind.Object)
            return false;

        var matched = 0;
        foreach (var field in fields)
        {
            if (!value.TryGetProperty(field.Name, out var property))
            {
                if (field.Required)
                    return false;
                continue;
            }
            if (!field.Accepts(property))
                return false;
            matched++;
        }
        return matched == value.GetPropertyCount();
    };

    private static Func<JsonElement, bool> ArrayOf(Func<JsonElement, bool> item, int min, int max) => value =>
        value.ValueKind == JsonValueKind.Array && value.GetArrayLength() >= min &&
        value.GetArrayLength() <= max && value.EnumerateArray().All(item);

    private static Func<JsonElement, bool> Nullish(Func<JsonElement, bool> accepts) => value =>
        value.ValueKind == JsonValueKind.Null || accepts(value);

    private static Func<JsonElement, bool> OneOf(params string[] values) => value =>
        String(value) && values.Contains(value.GetString(), StringComparer.Ordinal);

    private static Func<JsonElement, bool> Text(int max, int min = 0) => value =>
    {
        return String(value) && FitsUnicodeText(value.GetString()!, min, max);
    };

    private static bool FitsUnicodeText(string text, int min, int max)
    {
        var remaining = text.AsSpan();
        var count = 0;
        while (!remaining.IsEmpty)
        {
            if (Rune.DecodeFromUtf16(remaining, out _, out var consumed) != OperationStatus.Done || ++count > max)
                return false;
            remaining = remaining[consumed..];
        }
        return count >= min;
    }

    private static bool SankeyNodeId(JsonElement value) =>
        String(value) && value.GetString() is { Length: >= 1 and <= 64 } id &&
        id != "__proto__" && FitsUnicodeText(id, 1, 64);
    private static bool SankeyAmount(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && number is >= 1e-12 and <= 1e15;

    private static bool ColumnKey(JsonElement value) => CodeUnits(value, 64) && value.GetString() != "__proto__";
    private static bool CodeUnits(JsonElement value, int max) => String(value) && value.GetString()!.Length >= 1 &&
        value.GetString()!.Length <= max;
    private static bool String(JsonElement value) => value.ValueKind == JsonValueKind.String;
    private static bool Boolean(JsonElement value) => value.ValueKind is JsonValueKind.True or JsonValueKind.False;
    private static bool Finite(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number);
}
