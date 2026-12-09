using System.Text.Json;
using Perga.PolicyVm;

namespace Perga.PolicyVm.Tests;

public sealed class WidgetPayloadValidatorTests
{
    [Fact]
    public void InitialReportCompilesWithLiveBindingsAndInlineData()
    {
        var policy = new PolicyVm().Compile("""
            export default {
              id: 'editorial',
              title: 'Editorial',
              compute: () => ({
                metrics: { items: [{ label: 'Latency', value: '42 ms' }] },
                scale: { points: [{ value: 35 }, { value: 50 }] }
              }),
              report: {
                initialMarkdown: [
                  '# Overview',
                  '```perga-block widget',
                  '{"use":"builtin:metrics","from":"val:metrics"}',
                  '```',
                  '',
                  '```perga-block widget',
                  '{"use":"builtin:scale","from":"val:scale"}',
                  '```',
                  '',
                  '```perga-block widget',
                  '{"use":"builtin:list","data":{"items":[]}}',
                  '```'
                ].join('\n')
              }
            };
            """);

        Assert.True(policy.Manifest.HasCompute);
    }

    [Theory]
    [InlineData("builtin:metrics", """{"items":[{"label":"Latency","value":"42 ms","tone":"good","sparkline":[50,42]}]}""")]
    [InlineData("builtin:scale", """{"current":{"value":42},"points":[{"value":0,"emphasis":null},{"value":50,"note":"SLO"}]}""")]
    [InlineData("builtin:table", """{"columns":[{"key":"ci","label":"CI"}],"rows":[{"ci":{"text":"80%","meter":0.8},"ignored":5},{"ci":null},{}]}""")]
    [InlineData("builtin:table", """{"columns":[{"key":"a","label":"A"}],"rows":[{"a":{"text":"None","meter":null}}]}""")]
    [InlineData("builtin:list", """{"items":[{"id":"ci","title":"CI","status":"done","checks":[{"label":"Tests","status":"pass"}]}],"groups":["Engineering"]}""")]
    public void InlineWidgetsValidateWithoutATemplate(string use, string data)
    {
        using var document = JsonDocument.Parse($$"""{"use":"{{use}}","data":{{data}}}""");
        Assert.True(WidgetPayloadValidator.TryValidatePayload(
            document.RootElement, out var actualUse, out var error), error);
        Assert.Equal(use, actualUse);
    }

    [Theory]
    [InlineData("true", true)]
    [InlineData("false", true)]
    [InlineData("\"true\"", false)]
    [InlineData("1", false)]
    [InlineData("null", false)]
    public void DeclarativeTableColumnMarkdownAcceptsOnlyBooleans(string markdown, bool expected)
    {
        using var document = JsonDocument.Parse($$$"""
            {"use":"builtin:table","from":"val:rows","columns":[{"key":"name","label":"Name","markdown":{{{markdown}}}}]}
            """);
        var valid = WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out var error);
        Assert.True(valid == expected, error);
    }

    [Theory]
    [InlineData("""{"use":"builtin:flow","title":"Execution","height":140,"chrome":"framed"}""")]
    [InlineData("""{"use":"builtin:metrics","from":"val:results"}""")]
    [InlineData("""{"use":"builtin:metrics","from":"ref:metrics"}""")]
    [InlineData("""{"use":"builtin:scale","from":"data:results"}""")]
    [InlineData("""{"use":"builtin:sankey","from":"val:income"}""")]
    [InlineData("""{"use":"builtin:sankey","from":"data:income"}""")]
    [InlineData("""{"use":"builtin:sankey","from":"ref:research/income"}""")]
    [InlineData("""{"use":"builtin:list","from":"val:results"}""")]
    [InlineData("""{"use":"builtin:table","from":"data:results"}""")]
    [InlineData("""{"use":"builtin:memory","from":"val:pinned"}""")]
    [InlineData("""{"use":"builtin:memory","from":"val:topics"}""")]
    [InlineData("""{"use":"./widgets/chart.html","from":"val:results"}""")]
    public void WidgetBindingsValidateWithoutResolvingPaths(string payload)
    {
        using var document = JsonDocument.Parse(payload);
        Assert.True(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out var error), error);
    }

    [Theory]
    [InlineData("1e-12", "1e15", true)]
    [InlineData("1e15", "null", true)]
    [InlineData("9e-13", "1", false)]
    [InlineData("1.0000001e15", "1", false)]
    [InlineData("1e400", "1", false)]
    [InlineData("1", "0", false)]
    public void SankeyUsesTheSameBoundsForLinksAndShareDenominator(string value, string denominator, bool expected)
    {
        using var document = JsonDocument.Parse($$$"""
            {"use":"builtin:sankey","data":{"baseValue":{{{denominator}}},"nodes":[{"id":"\ud83d\ude00","label":"Cloud"},{"id":"b","label":"Revenue"}],
              "links":[{"source":"\ud83d\ude00","target":"b","value":{{{value}}}}]}}
            """);
        Assert.Equal(expected, WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _));
    }

    [Theory]
    [InlineData("a", "Cloud", "a", "b")]
    [InlineData("a", "Cloud", "b", "a")]
    [InlineData("a", "Cloud", "b", "b")]
    [InlineData("a", "Cloud", "b", "missing")]
    [InlineData("b", "Cloud", "a", "b")]
    [InlineData("__proto__", "Cloud", "a", "b")]
    [InlineData("""\ud800""", "Cloud", "a", "b")]
    [InlineData("a", """\udc00""", "a", "b")]
    public void SankeyRejectsInvalidGraphOrUnicode(string firstId, string label, string source, string target)
    {
        using var document = JsonDocument.Parse($$$"""
            {"use":"builtin:sankey","data":{"nodes":[{"id":"{{{firstId}}}","label":"{{{label}}}"},{"id":"b","label":"Revenue"}],
              "links":[{"source":"a","target":"b","value":1},{"source":"{{{source}}}","target":"{{{target}}}","value":2}]}}
            """);
        Assert.False(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _));
    }

    [Theory]
    [InlineData("""{"use":"builtin:memory"}""")]
    [InlineData("""{"use":"builtin:memory","view":"other"}""")]
    [InlineData("""{"use":"builtin:memory","view":"pinned","data":{}}""")]
    [InlineData("""{"use":"builtin:memory","from":"data:entries","columns":[{"key":"title","label":"Title"}]}""")]
    [InlineData("""{"use":"builtin:metrics"}""")]
    [InlineData("""{"use":"builtin:table","view":null,"data":{}}""")]
    [InlineData("""{"use":"builtin:list","view":"overview","data":{"items":[]}}""")]
    [InlineData("""{"use":"builtin:list","data":null}""")]
    [InlineData("""{"use":"builtin:list","data":[]}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"extra":true}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"title":"One","title":"Two"}""")]
    [InlineData("""{"use":"builtin:flow","view":"flow","data":{}}""")]
    [InlineData("""{"use":"builtin:flow","data":{}}""")]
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
    [InlineData("""{"use":"builtin:list","data":{"items":[{"id":"a","title":"A","status":"complete"}]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[{"id":"a","title":"A","checks":[{"label":"Tests","status":"done"}]}]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"title":"\ud800","items":[]}}""")]
    [InlineData("""{"use":"builtin:list","data":{"items":[]},"title":"\ud800"}""")]
    [InlineData("""{"use":"builtin:flow","from":"val:flow"}""")]
    [InlineData("""{"use":"builtin:flow","data":null}""")]
    [InlineData("""{"use":"builtin:memory","from":"data:pinned"}""")]
    [InlineData("""{"use":"builtin:memory","from":"val:pinned","data":{}}""")]
    [InlineData("""{"use":"builtin:list","from":"val:list","data":{"items":[]}}""")]
    [InlineData("""{"use":"./widgets/chart.html","from":"data:chart","data":null}""")]
    [InlineData("""{"use":"./widgets/chart.html"}""")]
    [InlineData("""{"use":"builtin:metrics","from":"unknown:metrics"}""")]
    [InlineData("""{"use":"builtin:table","from":"val:table","summary":{}}""")]
    public void InvalidInlinePayloadsFailClosed(string payload)
    {
        using var document = JsonDocument.Parse(payload);
        Assert.False(WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _));
    }

    [Theory]
    [InlineData(32_768, true)]
    [InlineData(32_769, false)]
    public void InlineDataSizeUsesUtf8BytesAndIncludesTheJsonObject(int targetBytes, bool accepted)
    {
        const int emojiCount = 2048;
        const int hanCount = 1300;
        var emoji = string.Concat(Enumerable.Repeat("😀", emojiCount));
        var cjk = new string('汉', hanCount);
        const string prefix = """{"columns":[{"key":"x","label":"X"}],"rows":[{"x":""" + "\"";
        const string separator = "\"},{\"x\":\"";
        const string suffix = "\"}]}";
        var padding = targetBytes - prefix.Length - separator.Length - suffix.Length - emojiCount * 12 - hanCount * 6;
        var data = prefix + emoji + separator + cjk + new string('x', padding) + suffix;
        using var document = JsonDocument.Parse($$"""{"use":"builtin:table","data":{{data}}}""");
        Assert.Equal(targetBytes, JsonSerializer.SerializeToUtf8Bytes(document.RootElement.GetProperty("data")).Length);
        var valid = WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out var error);
        Assert.True(valid == accepted, error);
        if (!accepted)
            Assert.Contains("UTF-8 bytes", error, StringComparison.Ordinal);

        using var escaped = JsonDocument.Parse(JsonSerializer.Serialize(document.RootElement));
        Assert.Equal(accepted, WidgetPayloadValidator.TryValidatePayload(escaped.RootElement, out _, out _));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("text")]
    [InlineData("code")]
    [InlineData("tag")]
    public void InlineTableCellStringsAreLimitedTo2048UnicodeRunes(string? field)
    {
        Assert.True(Validate(2048));
        Assert.False(Validate(2049));

        bool Validate(int count)
        {
            var value = string.Concat(Enumerable.Repeat("😀", count));
            var cell = field switch
            {
                null => JsonSerializer.Serialize(value),
                "text" => JsonSerializer.Serialize(new { text = value }),
                _ => JsonSerializer.Serialize(new Dictionary<string, string> { ["text"] = "", [field] = value })
            };
            using var document = JsonDocument.Parse($$$"""
                {"use":"builtin:table","data":{"columns":[{"key":"x","label":"X"}],"rows":[{"x":{{{cell}}}}]}}
                """);
            return WidgetPayloadValidator.TryValidatePayload(document.RootElement, out _, out _);
        }
    }
}
