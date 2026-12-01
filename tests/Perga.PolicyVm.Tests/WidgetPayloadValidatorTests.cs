using System.Text;
using System.Text.Json;
using Perga.PolicyVm;

namespace Perga.PolicyVm.Tests;

public sealed class WidgetPayloadValidatorTests
{
    [Theory]
    [InlineData("builtin:metrics", """{"items":[{"label":"Latency","value":"42 ms","tone":"good","sparkline":[50,42]}]}""")]
    [InlineData("builtin:scale", """{"current":{"value":42},"points":[{"value":0,"emphasis":null},{"value":50,"note":"SLO"}]}""")]
    [InlineData("builtin:table", """{"columns":[{"key":"ci","label":"CI"}],"rows":[{"ci":{"text":"80%","meter":0.8},"ignored":5},{"ci":null},{}]}""")]
    [InlineData("builtin:list", """{"items":[{"id":"ci","title":"CI","status":"done","checks":[{"label":"Tests","status":"pass"}]}],"groups":["Engineering"]}""")]
    public void InlineWidgetsRequireTheExperimentAndDoNotRequireTemplateViews(string use, string data)
    {
        using var document = JsonDocument.Parse($$"""{"use":"{{use}}","data":{{data}}}""");
        Assert.False(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _, out var legacyError));
        Assert.Equal("Expected a JSON object with non-empty 'use' and 'view' strings.", legacyError);
        Assert.True(WidgetPayloadValidator.TryValidatePayload(
            document.RootElement, out var actualUse, out var view, out var error, allowInlinePrimitives: true), error);
        Assert.Equal(use, actualUse);
        Assert.Empty(view);
        Assert.Empty(WidgetPayloadValidator.ValidateReferences(actualUse, view, null, null, allowInlinePrimitives: true));
    }

    [Theory]
    [InlineData("builtin:metrics")]
    [InlineData("builtin:scale")]
    public void NewBuiltinsCanResolveRuntimeTemplateViews(string use)
    {
        using var document = JsonDocument.Parse($$"""{"use":"{{use}}","view":"results"}""");
        Assert.False(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _, out _));
        Assert.True(WidgetPayloadValidator.TryValidatePayload(
            document.RootElement, out var actualUse, out var view, out var error, allowInlinePrimitives: true), error);
        Assert.Empty(WidgetPayloadValidator.ValidateReferences(actualUse, view, ["results"], null, allowInlinePrimitives: true));
        Assert.Equal("unknown_widget_view", Assert.Single(
            WidgetPayloadValidator.ValidateReferences(actualUse, view, [], null, allowInlinePrimitives: true)).Code);
    }

    [Theory]
    [InlineData("""{"use":"builtin:metrics"}""")]
    [InlineData("""{"use":"builtin:table","view":null,"data":{}}""")]
    [InlineData("""{"use":"builtin:list","view":"overview","data":{"items":[]}}""")]
    [InlineData("""{"use":"builtin:list","data":null}""")]
    [InlineData("""{"use":"builtin:list","data":[]}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"extra":true}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"title":"One","title":"Two"}""")]
    [InlineData("""{"use":"builtin:flow","view":"flow","data":{}}""")]
    [InlineData("""{"use":"builtin:flow","view":"other"}""")]
    [InlineData("""{"use":"./widgets/chart.html","view":"chart","data":null}""")]
    [InlineData("""{"use":"./widgets/chart.html","data":{}}""")]
    [InlineData("""{"use":"builtin:metrics","data":{"items":[]}}""")]
    [InlineData("""{"use":"builtin:metrics","data":{"items":[{"label":"Rate","value":99}]}}""")]
    [InlineData("""{"use":"builtin:metrics","data":{"items":[{"label":"Rate","value":"99%","sparkline":[1,null]}]}}""")]
    [InlineData("""{"use":"builtin:metrics","data":{"items":[{"label":"Rate","value":"99%","sparkline":[1,1e400]}]}}""")]
    [InlineData("""{"use":"builtin:scale","data":{"points":[{"value":0}]}}""")]
    [InlineData("""{"use":"builtin:scale","data":{"points":[{"value":0,"extra":1},{"value":1}]}}""")]
    [InlineData("""{"use":"builtin:scale","data":{"points":[{"value":0},{"value":1}],"current":{"label":"Missing"}}}""")]
    [InlineData("""{"use":"builtin:table","data":{"columns":[{"key":"__proto__","label":"Broken"}],"rows":[]}}""")]
    [InlineData("""{"use":"builtin:table","data":{"columns":[{"key":"a","label":"A"},{"key":"a","label":"B"}],"rows":[]}}""")]
    [InlineData("""{"use":"builtin:table","data":{"columns":[{"key":"a","label":"A"}],"rows":[{"a":{"text":"110%","meter":1.1}}]}}""")]
    [InlineData("""{"use":"builtin:table","data":{"columns":[{"key":"a","label":"A"}],"rows":[{"a":{"text":"None","meter":null}}]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[{"id":"a","title":"A","status":"complete"}]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[{"id":"a","title":"A","checks":[{"label":"Tests","status":"done"}]}]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"title":"\ud800","items":[]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"title":"\ud800"}""")]
    public void InvalidInlinePayloadsFailClosed(string payload)
    {
        using var document = JsonDocument.Parse(payload);
        Assert.False(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _, out _, true));
    }

    [Theory]
    [InlineData(32_768, true)]
    [InlineData(32_769, false)]
    public void InlineDataSizeUsesUtf8BytesAndIncludesTheJsonObject(int targetBytes, bool accepted)
    {
        var header = """{"columns":[{"key":"x","label":"X"}],"rows":[{"x":""" + '"';
        const string footer = "\"}]}";
        var remaining = targetBytes - Encoding.UTF8.GetByteCount(header + footer);
        var data = header + new string('汉', remaining / 3) + new string('x', remaining % 3) + footer;
        using var document = JsonDocument.Parse($$"""{"use":"builtin:table","data":{{data}}}""");
        Assert.Equal(accepted, WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _, out var error, true));
        if (!accepted)
            Assert.Contains("UTF-8 bytes", error, StringComparison.Ordinal);

        using var escaped = JsonDocument.Parse(JsonSerializer.Serialize(document.RootElement));
        Assert.Equal(accepted, WidgetPayloadValidator.TryValidatePayload(escaped.RootElement, out _, out _, out _, true));
    }
}
