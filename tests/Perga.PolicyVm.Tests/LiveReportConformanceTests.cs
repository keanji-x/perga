using System.Text.Json;
using Perga.Contracts;

namespace Perga.PolicyVm.Tests;

public sealed class LiveReportConformanceTests
{
    public static IEnumerable<object[]> Cases(string section)
    {
        var fixture = Path.Combine(AppContext.BaseDirectory, "live-report-conformance.json");
        using var document = JsonDocument.Parse(File.ReadAllText(fixture));
        foreach (var entry in document.RootElement.GetProperty(section).EnumerateArray())
            yield return [entry.GetRawText()];
    }

    [Theory]
    [MemberData(nameof(Cases), "readablePaths")]
    public void ReadablePathAndBindingMatchTheFixture(string json)
    {
        var entry = JsonSerializer.Deserialize<JsonElement>(json);
        var path = entry.GetProperty("path").GetString()!;
        var valid = entry.GetProperty("valid").GetBoolean();
        Assert.Equal(valid, DataPath.TryParseReadablePath(path, out var segments));
        if (valid)
            Assert.Equal(path, string.Join('/', segments));
        var table = JsonSerializer.SerializeToElement(new
        {
            use = "builtin:table",
            from = "data:" + path,
            columns = new[] { new { key = "last", label = "Last" } }
        });
        Assert.Equal(valid, WidgetPayloadValidator.TryValidatePayload(table, out _, out _, out _));
    }

    [Theory]
    [MemberData(nameof(Cases), "writablePaths")]
    public void WritablePathAndFlowRoutingMatchTheFixture(string json)
    {
        var entry = JsonSerializer.Deserialize<JsonElement>(json);
        var path = entry.GetProperty("path").GetString()!;
        var valid = entry.GetProperty("valid").GetBoolean();
        Assert.Equal(valid, DataPath.TryParseWritablePath(path, out var segments));
        if (valid)
            Assert.Equal(path, string.Join('/', segments));
        var errors = new List<FlowValidationErrorDto>();
        FlowSyntax.ValidateActionOptions(new("run", Cmd: "feed", Into: new(path, "merge")), "do", errors);
        Assert.Equal(valid, errors.Count == 0);
    }

    [Theory]
    [MemberData(nameof(Cases), "declarativeTables")]
    public void DeclarativeTableMatchesTheFixture(string json)
    {
        var entry = JsonSerializer.Deserialize<JsonElement>(json);
        Assert.Equal(entry.GetProperty("valid").GetBoolean(),
            WidgetPayloadValidator.TryValidatePayload(entry.GetProperty("payload"), out _, out _, out _));
    }

    [Theory]
    [MemberData(nameof(Cases), "tableCells")]
    public void TableCellContentMatchesTheFixture(string json)
    {
        var entry = JsonSerializer.Deserialize<JsonElement>(json);
        var widget = JsonSerializer.SerializeToElement(new
        {
            use = "builtin:table",
            data = new
            {
                columns = new[] { new { key = "last", label = "Last" } },
                rows = new[] { new { last = entry.GetProperty("cell") } }
            }
        });
        Assert.Equal(entry.GetProperty("valid").GetBoolean(),
            WidgetPayloadValidator.TryValidatePayload(widget, out _, out _, out _));
    }
}
