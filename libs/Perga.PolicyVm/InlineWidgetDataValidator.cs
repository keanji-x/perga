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

    private static readonly Func<JsonElement, bool> List = Shape(
        new("items", ArrayOf(ListItem, 0, 100), Required: true),
        new("title", Nullish(EditorialText)),
        new("summary", Nullish(EditorialText)),
        new("groups", Nullish(ArrayOf(NonEmptyTitle, 0, 100))));

    internal static bool IsValid(string use, JsonElement data) => use switch
    {
        "builtin:metrics" => Metrics(data),
        "builtin:scale" => Scale(data),
        "builtin:table" => Table(data),
        "builtin:list" => List(data),
        _ => false
    };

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
        if (!String(value))
            return false;
        var count = value.GetString()!.EnumerateRunes().Take(max + 1).Count();
        return count >= min && count <= max;
    };

    private static bool ColumnKey(JsonElement value) => CodeUnits(value, 64) && value.GetString() != "__proto__";
    private static bool CodeUnits(JsonElement value, int max) => String(value) && value.GetString()!.Length >= 1 &&
        value.GetString()!.Length <= max;
    private static bool String(JsonElement value) => value.ValueKind == JsonValueKind.String;
    private static bool Boolean(JsonElement value) => value.ValueKind is JsonValueKind.True or JsonValueKind.False;
    private static bool Finite(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number);
}
