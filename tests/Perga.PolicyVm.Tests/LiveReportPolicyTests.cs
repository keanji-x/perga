using System.Text.Json;
using Perga.Contracts;

namespace Perga.PolicyVm.Tests;

public sealed class LiveReportPolicyTests
{
    private readonly PolicyVm _vm = new();
    private static JsonElement Json(string json) => JsonSerializer.Deserialize<JsonElement>(json);
    private static readonly JsonElement Empty = Json("{}");

    [Theory]
    [InlineData("", false)]
    [InlineData(", before() { return Allow(); }", true)]
    [InlineData(", setup() { return {}; }", true)]
    public void HookManifestConservativelyTracksSetup(string fields, bool expected)
    {
        var manifest = _vm.Compile("export default { id: 'test', title: 'Test'" + fields + " };").Manifest;
        Assert.Equal(expected, manifest.HasBefore);
    }

    [Fact]
    public void SchemalessPatchesMergeKeyedArraysAndDeduplicate()
    {
        var seed = _vm.PatchSchemalessData(Empty, Json("""{"items":[{"id":"a","price":3},{"id":"b"}]}"""), "first", "seed");
        var patch = Json("""{"items":{"$upsert":[{"id":"a","shares":4}],"$delete":["b"]}}""");
        var next = _vm.PatchSchemalessData(seed.NextData, patch, "second", "feed");
        Assert.True(next.Valid);
        var item = Assert.Single(next.NextData.GetProperty("items").EnumerateArray());
        Assert.Equal(3, item.GetProperty("price").GetInt32());
        Assert.Equal(4, item.GetProperty("shares").GetInt32());
        Assert.Equal("feed", item.GetProperty("_meta").GetProperty("source").GetString());
        Assert.True(JsonElement.DeepEquals(next.NextData,
            _vm.PatchSchemalessData(next.NextData, patch, "later", "feed").NextData));
        Assert.False(_vm.PatchSchemalessData(next.NextData, Json("""{"quotes":{"constructor":{}}}"""), "later", "feed").Valid);
    }

    [Fact]
    public void NestedReplacementRemovesStaleKeysAndKeepsSiblingNamespaces()
    {
        var data = Json("""{"market":{"quotes":{"sticky":1,"stale":2},"status":"open"},"holdings":[1]}""");
        var route = new FlowDataIntoSpecDto("market/quotes", "replace");
        var next = _vm.PatchSchemalessData(data, Json("""{"sticky":3}"""), "now", "flow:quotes", route);
        Assert.True(next.Valid);
        var market = next.NextData.GetProperty("market");
        Assert.Equal("open", market.GetProperty("status").GetString());
        Assert.Equal(1, next.NextData.GetProperty("holdings")[0].GetInt32());
        var quotes = market.GetProperty("quotes");
        Assert.False(quotes.TryGetProperty("stale", out _));
        Assert.Equal(3, quotes.GetProperty("sticky").GetInt32());
        Assert.Equal("now", quotes.GetProperty("_meta").GetProperty("updatedAt").GetString());
        Assert.True(JsonElement.DeepEquals(next.NextData,
            _vm.PatchSchemalessData(next.NextData, Json("""{"sticky":3}"""), "later", "flow:quotes", route).NextData));
    }

    [Theory]
    [InlineData("merge", "[1]")]
    [InlineData("merge", "null")]
    [InlineData("merge", "3")]
    [InlineData("replace", "[1]")]
    [InlineData("replace", "null")]
    [InlineData("replace", "3")]
    public void NestedRoutesRejectExistingNonObjectAncestors(string mode, string holdings)
    {
        var data = Json($$$"""{"market":{"holdings":{{{holdings}}} }}""");
        var result = _vm.PatchSchemalessData(data, Json("""{"A":4}"""), "now", "flow:quotes",
            new FlowDataIntoSpecDto("market/holdings/prices", mode));

        Assert.False(result.Valid);
        var error = Assert.Single(result.Errors);
        Assert.Equal("market/holdings", error.Path);
        Assert.Contains("object", error.Message);
        Assert.True(JsonElement.DeepEquals(data, result.NextData));
    }

    [Fact]
    public void TemplateComputeOnlyEnumeratesBusinessKeys()
    {
        var policy = _vm.Compile("""
            export default {
              id: 'market', title: 'Market',
              data: { initial: () => ({ quotes: { '0700.HK': 9 } }) },
              compute(data) {
                const keys = Object.keys(data.quotes);
                const entries = Object.entries(data.quotes);
                if (keys.join() !== '0700.HK' || entries.length !== 1 || !data.quotes._meta.updatedAt)
                  throw new Error('Quote metadata leaked or was lost');
                return { quote: { value: entries[0][1], time: data.quotes._meta.updatedAt } };
              }
            };
            """);
        var data = Json("""{"quotes":{"0700.HK":9,"_meta":{"updatedAt":"now"}}}""");
        var projection = _vm.EvaluateTemplateCompute(policy, data, Empty, Empty)!;
        Assert.True(projection.Ok, projection.Error);
        var quote = projection.Computed!.Value.GetProperty("quote");
        Assert.Equal(9, quote.GetProperty("value").GetInt32());
        Assert.Equal("now", quote.GetProperty("time").GetString());
    }

    [Fact]
    public void TemplateHooksReadMetadataWithoutEnumeratingIt()
    {
        var policy = _vm.Compile("""
            function describe(data) {
              const keys = Object.keys(data.quotes).join();
              const entries = Object.entries(data.quotes).map(([key]) => key).join();
              return keys + ':' + entries + ':' + data.quotes._meta.updatedAt;
            }
            export default {
              id: 'market', title: 'Market',
              headerView: ({data}) => ({ badges: [{ label: describe(data) }] }),
              turnContext: ({data}) => describe(data),
              before(action, {data}) {
                return describe(data) === 'BRK.B:BRK.B:now' ? Allow() : Deny('Unexpected quote data');
              }
            };
            """);
        var data = Json("""{"quotes":{"BRK.B":{"last":500},"_meta":{"updatedAt":"now"}}}""");
        var view = _vm.EvaluateHeaderView(policy, new("track", Empty), data);
        Assert.Equal("BRK.B:BRK.B:now", Assert.Single(view!.Badges!).Label);
        var turn = _vm.PrepareTurn(policy, new("track", "session", true, null, 0, Empty), data);
        Assert.Equal("BRK.B:BRK.B:now", turn.Context);
        Assert.IsType<GuardDecision.Allow>(turn.Decision);
    }

    [Fact]
    public void ComputeCanReadMetadataWithoutEnumeratingIt()
    {
        var data = Json("""
            {"quotes":{"A":4,"_meta":{"updatedAt":"now"}},"positions":[{"id":"A","_meta":{"source":"feed"}}],"_meta":{"source":"root"}}
            """);
        var result = _vm.EvaluateCompute("""
            export function compute(data, kernel, inputs) {
              return { quotes: {...data.quotes}, rootKeys: Object.keys(data),
                total: Object.entries(data.quotes).reduce((s, [key, v]) => s + v, 0),
                position: Object.keys(data.positions[0]), time: data.quotes._meta.updatedAt,
                frozen: Object.isFrozen(inputs), count: kernel.count };
            }
            """, data, Json("""{"count":2}"""), Empty);
        Assert.True(result.Ok, result.Error);
        var computed = result.Computed!.Value;
        Assert.False(computed.GetProperty("quotes").TryGetProperty("_meta", out _));
        Assert.Equal(2, computed.GetProperty("rootKeys").GetArrayLength());
        Assert.Equal(4, computed.GetProperty("total").GetInt32());
        Assert.Equal("id", computed.GetProperty("position")[0].GetString());
        Assert.Equal("now", computed.GetProperty("time").GetString());
        Assert.True(computed.GetProperty("frozen").GetBoolean());
        Assert.Equal(2, computed.GetProperty("count").GetInt32());
    }

    [Fact]
    public void TrackAndTemplateComputeReceiveDeeplyFrozenMountsWithHiddenMetadata()
    {
        const string inspect = """
            function inspect(data, kernel, inputs, refs) {
              if (!Object.isFrozen(refs)) throw new Error('Mounts must be frozen.');
              const market = refs.market;
              if (!market) return { keys: Object.keys(refs) };
              let blocked = false;
              try { market.rows[0].last = 999; } catch { blocked = true; }
              return { frozen: [refs, market, market.rows, market.rows[0], market._meta].every(Object.isFrozen),
                keys: Object.keys(market), rowKeys: Object.keys(market.rows[0]),
                source: market._meta.source, value: market.rows[0].last, blocked };
            }
            """;
        var refs = Json("""{"market":{"rows":[{"last":42,"_meta":{"source":"row"}}],"_meta":{"source":"feed"}}}""");
        var compute = _vm.EvaluateCompute(inspect + "\nexport default inspect;", Empty, Empty, Empty, refs);
        Assert.True(compute.Ok, compute.Error);
        var policy = _vm.Compile(inspect + """

            export default { id: 'mounts', title: 'Mounts', compute: inspect };
            """);
        var template = _vm.EvaluateTemplateCompute(policy, Empty, Empty, Empty, refs: refs)!;
        Assert.True(template.Ok, template.Error);
        foreach (var result in new[] { compute.Computed!.Value, template.Computed!.Value })
        {
            Assert.True(result.GetProperty("frozen").GetBoolean());
            Assert.True(result.GetProperty("blocked").GetBoolean());
            Assert.Equal("rows", Assert.Single(result.GetProperty("keys").EnumerateArray()).GetString());
            Assert.Equal("last", Assert.Single(result.GetProperty("rowKeys").EnumerateArray()).GetString());
            Assert.Equal("feed", result.GetProperty("source").GetString());
            Assert.Equal(42, result.GetProperty("value").GetInt32());
        }
    }

    [Theory]
    [InlineData("{}", true)]
    [InlineData("""{"toString":{"last":42}}""", false)]
    public void MountNamespaceOnlyResolvesOwnNames(string json, bool missing)
    {
        const string inspect = """
            function inspect(data, kernel, inputs, refs) {
              return {
                prototypeFree: Object.getPrototypeOf(refs) === null,
                missing: refs.toString === undefined,
                value: refs.toString?.last ?? null,
              };
            }
            """;
        var refs = Json(json);
        var compute = _vm.EvaluateCompute(inspect + "\nexport default inspect;", Empty, Empty, Empty, refs);
        Assert.True(compute.Ok, compute.Error);
        var policy = _vm.Compile(inspect + """

            export default { id: 'mounts', title: 'Mounts', compute: inspect };
            """);
        var template = _vm.EvaluateTemplateCompute(policy, Empty, Empty, Empty, refs: refs)!;
        Assert.True(template.Ok, template.Error);
        foreach (var result in new[] { compute.Computed!.Value, template.Computed!.Value })
        {
            Assert.Equal(missing, result.GetProperty("missing").GetBoolean());
            Assert.True(result.GetProperty("prototypeFree").GetBoolean());
            Assert.Equal(missing ? (int?)null : 42, result.GetProperty("value").Deserialize<int?>());
        }
    }

    [Theory]
    [InlineData("export default function (", "JavaScript error")]
    [InlineData("export default () => { throw new Error('broken'); };", "broken")]
    [InlineData("export default () => 3;", "JSON object")]
    [InlineData("export default async () => ({});", "JSON object")]
    [InlineData("export default () => { while (true) {} };", "sandbox")]
    [InlineData("import './other.js'; export default () => ({});", "module")]
    [InlineData("export default () => { const x = {}; x.self = x; return x; };", "nesting")]
    public void ComputeFailureReturnsADiagnostic(string source, string diagnostic)
    {
        var result = _vm.EvaluateCompute(source, Empty, Empty, Empty);
        Assert.False(result.Ok);
        Assert.Null(result.Computed);
        Assert.Contains(diagnostic, result.Error, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("""{"use":"builtin:table","from":"data:quotes","columns":[{"key":"p","label":"Price","format":"currency:USD:2"}],"summary":{"p":{"from":"val:total","format":"number:1","sign":"always","tone":"sign"}}}""", true)]
    [InlineData("""{"use":"builtin:table","view":"legacy"}""", false)]
    [InlineData("""{"use":"builtin:list","from":"val:rows","columns":[{"key":"x","label":"X"}]}""", false)]
    [InlineData("""{"use":"builtin:table","view":"legacy","from":"val:rows","columns":[{"key":"x","label":"X"}]}""", false)]
    [InlineData("""{"use":"builtin:table","from":"data:quotes/__proto__","columns":[{"key":"x","label":"X"}]}""", false)]
    [InlineData("""{"use":"builtin:table","from":"val:rows","columns":[{"key":"x","label":"X","format":"percent:7"}]}""", false)]
    [InlineData("""{"use":"builtin:table","from":"val:rows","columns":[{"key":"x","label":"X"},{"key":"x","label":"Y"}]}""", false)]
    [InlineData("""{"use":"builtin:table","from":"val:rows","columns":[{"key":"x","label":"X"}],"summary":{"unknown":"Total"}}""", false)]
    [InlineData("""{"use":"builtin:table","from":"val:rows","columns":[{"key":"x","label":"X","sign":"+"}]}""", false)]
    [InlineData("""{"use":"builtin:table","from":"val:rows","columns":[{"key":"x","label":"X","tone":"red"}]}""", false)]
    public void DeclarativeTableContractIsStrict(string json, bool valid) =>
        Assert.Equal(valid, WidgetPayloadValidator.TryValidatePayload(Json(json), out _, out _));
}
