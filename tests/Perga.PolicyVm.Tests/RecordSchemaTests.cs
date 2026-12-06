using System.Text.Json;
using Perga.Contracts;

namespace Perga.PolicyVm.Tests;

public sealed class RecordSchemaTests
{
    private const string Schema = """
        export default {
          id: 'market', title: 'Market',
          data: { schema: t => ({
            quotes: t.record(t.object({
              last: t.number(),
              currency: t.string().default('USD'),
              details: t.object({ high: t.number(), low: t.number() }).optional(),
              note: t.string().optional()
            })),
            signals: t.record(t.record(t.number().optional())).optional()
          }) }
        };
        """;
    private const string Seed = """
        {"quotes":{
          "0700.HK":{"last":541,"details":{"high":550,"low":520}},
          "600519.SH":{"last":1420},
          "BRK.B":{"last":500,"note":"previous"}
        }}
        """;

    private readonly PolicyVm _vm = new();
    private static readonly JsonElement Empty = Json("{}");

    [Fact]
    public void RecordEntriesReceiveDefaultsAndOnlyChangedObjectsReceiveNewMetadata()
    {
        var policy = _vm.Compile(Schema);
        var initial = Patch(policy, Empty, Seed, "first");
        Assert.True(initial.Valid);
        var before = initial.NextData.GetProperty("quotes");
        Assert.Equal("USD", before.GetProperty("BRK.B").GetProperty("currency").GetString());
        Assert.Equal("first", UpdatedAt(before.GetProperty("0700.HK").GetProperty("details")));

        const string patch = """
            {"quotes":{"0700.HK":{"details":{"high":555}},"600519.SH":{"last":1420},"BRK.B":{"note":null}},
              "signals":{"market / USA":{"signal":null}}}
            """;
        var updated = Patch(policy, initial.NextData, patch, "second");
        Assert.True(updated.Valid);
        var quotes = updated.NextData.GetProperty("quotes");
        var hongKong = quotes.GetProperty("0700.HK");
        var details = hongKong.GetProperty("details");
        Assert.Equal(541, hongKong.GetProperty("last").GetInt32());
        Assert.Equal(555, details.GetProperty("high").GetInt32());
        Assert.Equal(520, details.GetProperty("low").GetInt32());
        Assert.Equal("second", UpdatedAt(details));
        Assert.Equal("second", UpdatedAt(hongKong));
        Assert.False(quotes.TryGetProperty("_meta", out _));
        Assert.Equal("second", UpdatedAt(updated.NextData));
        Assert.Equal(before.GetProperty("600519.SH").GetRawText(), quotes.GetProperty("600519.SH").GetRawText());
        Assert.Equal(JsonValueKind.Null, quotes.GetProperty("BRK.B").GetProperty("note").ValueKind);
        Assert.Equal(JsonValueKind.Null, updated.NextData.GetProperty("signals").GetProperty("market / USA")
            .GetProperty("signal").ValueKind);
        Assert.False(updated.NextData.GetProperty("signals").TryGetProperty("_meta", out _));
        Assert.False(updated.NextData.GetProperty("signals").GetProperty("market / USA").TryGetProperty("_meta", out _));
        Assert.Equal(updated.NextData.GetRawText(), Patch(policy, updated.NextData, patch, "later").NextData.GetRawText());
    }

    [Theory]
    [InlineData("replace", """{"0700.HK":{"last":541,"details":{"low":520,"high":550}},"BRK.B":{"last":501}}""")]
    [InlineData("merge", """{"$delete":["BRK.B","600519.SH","0700.HK"],"0700.HK":{"last":541,"details":{"low":520,"high":550}},"BRK.B":{"last":501}}""")]
    public void ReplacementAndDeleteThenReinsertKeepProvenanceAfterDefaults(string mode, string patch)
    {
        var policy = _vm.Compile(Schema);
        var initial = Patch(policy, Empty, Seed, "first").NextData;
        var route = new FlowDataIntoSpecDto("quotes", mode);
        var updated = Patch(policy, initial, patch, "second", route);
        Assert.True(updated.Valid);
        var quotes = updated.NextData.GetProperty("quotes");
        Assert.False(quotes.TryGetProperty("_meta", out _));
        Assert.False(quotes.TryGetProperty("600519.SH", out _));
        Assert.False(quotes.GetProperty("BRK.B").TryGetProperty("note", out _));
        Assert.Equal(501, quotes.GetProperty("BRK.B").GetProperty("last").GetInt32());
        Assert.Equal("second", UpdatedAt(quotes.GetProperty("BRK.B")));
        Assert.Equal("first", UpdatedAt(quotes.GetProperty("0700.HK")));
        Assert.Equal("first", UpdatedAt(quotes.GetProperty("0700.HK").GetProperty("details")));
        Assert.Equal(updated.NextData.GetRawText(),
            Patch(policy, updated.NextData, patch, "later", route).NextData.GetRawText());
    }

    [Fact]
    public void LargeRecordReplacementWithOmittedDefaultsPreservesTheRawSnapshot()
    {
        var policy = _vm.Compile("""
            export default { id: 'market', title: 'Market', data: { schema: t => ({
              quotes: t.record(t.object({ last: t.number(), currency: t.string().default('USD') }))
            }) } };
            """);
        var quotes = Enumerable.Range(0, 700).ToDictionary(i => $"quote{i}", i => new { last = i });
        var route = new FlowDataIntoSpecDto("quotes", "replace");
        var snapshot = JsonSerializer.Serialize(quotes);
        var initial = Patch(policy, Empty, snapshot, "first", route);
        Assert.True(initial.Valid);
        var before = initial.NextData.GetProperty("quotes");
        Assert.Equal(700, before.EnumerateObject().Count());
        Assert.Equal("USD", before.GetProperty("quote699").GetProperty("currency").GetString());
        Assert.Equal("first", UpdatedAt(before.GetProperty("quote699")));

        var result = Patch(policy, initial.NextData, snapshot, "second", route);

        Assert.True(result.Valid);
        Assert.Equal(initial.NextData.GetRawText(), result.NextData.GetRawText());
    }

    [Fact]
    public void ArrayDefaultRefreshPreservesKeyedMetadataAndRespectsItemOrder()
    {
        var policy = _vm.Compile("""
            export default { id: 'market', title: 'Market', data: { schema: t => ({
              items: t.array(t.object({
                id: t.id().default('a'), code: t.id().optional(), price: t.number()
              }))
            }) } };
            """);
        var route = new FlowDataIntoSpecDto("items", "replace");
        const string snapshot = """[{"code":"legacy-a","price":1},{"id":"b","price":2}]""";
        var initial = Patch(policy, Empty, snapshot, "first", route);
        Assert.True(initial.Valid);

        var refresh = Patch(policy, initial.NextData, snapshot, "second", route);
        Assert.True(refresh.Valid);
        Assert.Equal(initial.NextData.GetRawText(), refresh.NextData.GetRawText());

        var reordered = Patch(policy, initial.NextData,
            """[{"id":"b","price":2},{"code":"legacy-a","price":1}]""", "second", route);
        Assert.True(reordered.Valid);
        var items = reordered.NextData.GetProperty("items");
        Assert.Equal(new[] { "b", "a" }, items.EnumerateArray().Select(item => item.GetProperty("id").GetString()));
        Assert.All(items.EnumerateArray(), item => Assert.Equal("first", UpdatedAt(item)));
    }

    [Theory]
    [InlineData("""[{"id":"a","$delete":["b"]}]""", true, "$delete")]
    [InlineData("""{"items":{"$upsert":[{"id":"a","$delete":["b"]}]}}""", false, "$delete")]
    [InlineData("""{"items":{"$upsert":[{"id":"new","details":{"$upsert":[]}}]}}""", false, "$upsert")]
    public void ArrayLiteralsRejectReservedOperatorsWithoutChangingTheSnapshot(string patch, bool replace, string op)
    {
        var initial = Json("""{ "items": [{ "id": "a" }, { "id": "b" }] }""");

        var result = _vm.PatchSchemalessData(initial, Json(patch), "second", "test",
            replace ? new("items", "replace") : null);

        Assert.False(result.Valid);
        Assert.Contains(op, Assert.Single(result.Errors).Message);
        Assert.Equal(initial.GetRawText(), result.NextData.GetRawText());
    }

    [Fact]
    public void ArrayReplacementPreservesMetadataOfUnchangedNestedRecordEntries()
    {
        var policy = _vm.Compile("""
            export default { id: 'market', title: 'Market', data: { schema: t => ({
              items: t.array(t.object({
                id: t.id(),
                quotes: t.record(t.object({ last: t.number(), currency: t.string().default('USD') }))
              }))
            }) } };
            """);
        var route = new FlowDataIntoSpecDto("items", "replace");
        var initial = Patch(policy, Empty, """[{"id":"a","quotes":{"A":{"last":1}}}]""", "first", route);
        Assert.True(initial.Valid);
        var before = initial.NextData.GetProperty("items")[0];
        Assert.Equal("first", UpdatedAt(before));
        Assert.False(before.GetProperty("quotes").TryGetProperty("_meta", out _));
        Assert.Equal("first", UpdatedAt(before.GetProperty("quotes").GetProperty("A")));

        var result = Patch(policy, initial.NextData, """
            [{"id":"a","quotes":{"A":{"last":1,"currency":"USD"}}},{"id":"b","quotes":{"B":{"last":2}}}]
            """, "second", route);

        Assert.True(result.Valid);
        var items = result.NextData.GetProperty("items");
        Assert.Equal(before.GetRawText(), items[0].GetRawText());
        Assert.False(items[1].GetProperty("quotes").TryGetProperty("_meta", out _));
        Assert.Equal("second", UpdatedAt(items[1].GetProperty("quotes").GetProperty("B")));
    }

    [Fact]
    public void InitialDefaultsStampObjectsButDoNotAddKeysToRecords()
    {
        var policy = _vm.Compile("""
            export default { id: 'market', title: 'Market', data: { schema: t => ({
              market: t.object({
                quotes: t.record(t.object({ last: t.number(), unit: t.string().default('USD') }))
                  .default({ A: { last: 1 } })
              }).default({}),
              history: t.array(t.record(t.object({ last: t.number() }))).default([{ B: { last: 2 } }])
            }) } };
            """);

        var initial = _vm.InitData(policy, Empty);
        var market = initial.GetProperty("market");
        var quotes = market.GetProperty("quotes");
        var history = initial.GetProperty("history")[0];
        Assert.NotNull(UpdatedAt(initial));
        Assert.NotNull(UpdatedAt(market));
        Assert.False(quotes.TryGetProperty("_meta", out _));
        Assert.NotNull(UpdatedAt(quotes.GetProperty("A")));
        Assert.Equal("USD", quotes.GetProperty("A").GetProperty("unit").GetString());
        Assert.False(history.TryGetProperty("_meta", out _));
        Assert.NotNull(UpdatedAt(history.GetProperty("B")));
    }

    [Fact]
    public void ArrayLiteralsAndKeyedUpsertsKeepNestedRecordsPureWithoutDefaults()
    {
        var policy = _vm.Compile("""
            export default { id: 'market', title: 'Market', data: { schema: t => ({
              history: t.array(t.record(t.object({ last: t.number() }))),
              groups: t.array(t.object({ id: t.id(), quotes: t.record(t.object({ last: t.number() })) }))
            }) } };
            """);
        var initial = Patch(policy, Empty, """{"history":[{"A":{"last":1}}],"groups":[]}""", "first");
        Assert.True(initial.Valid);
        var record = initial.NextData.GetProperty("history")[0];
        Assert.False(record.TryGetProperty("_meta", out _));
        Assert.Equal("first", UpdatedAt(record.GetProperty("A")));

        const string patch = """{"groups":{"$upsert":[{"id":"a","quotes":{"A":{"last":2}}}]}}""";
        var updated = Patch(policy, initial.NextData, patch, "second");
        Assert.True(updated.Valid);
        var item = updated.NextData.GetProperty("groups")[0];
        var quotes = item.GetProperty("quotes");
        Assert.Equal("second", UpdatedAt(item));
        Assert.False(quotes.TryGetProperty("_meta", out _));
        Assert.Equal("second", UpdatedAt(quotes.GetProperty("A")));
        Assert.Equal(updated.NextData.GetRawText(), Patch(policy, updated.NextData, patch, "later").NextData.GetRawText());
    }

    [Fact]
    public void ReplacementRejectsDeleteOperatorAndPreservesSnapshot()
    {
        var policy = _vm.Compile(Schema);
        var initial = Patch(policy, Empty, Seed, "first");
        Assert.True(initial.Valid);

        var result = Patch(policy, initial.NextData, """{"$delete":["BRK.B"]}""", "second",
            new("quotes", "replace"));

        Assert.False(result.Valid);
        var error = Assert.Single(result.Errors);
        Assert.Equal("quotes", error.Path);
        Assert.Equal("Unsupported patch operator '$delete'.", error.Message);
        Assert.Equal(initial.NextData.GetRawText(), result.NextData.GetRawText());
    }

    [Fact]
    public void DeleteOnlyNoOpsPreserveTheRawSnapshotAndDoNotCreateAncestors()
    {
        var initial = Json("""{ "quotes": { "BRK.B": { "last": 2 } }, "_meta": { "updatedAt": "first" } }""");
        var patch = Json("""{"quotes":{"$delete":["missing"]},"missing":{"$delete":["BRK.B"]},"market":{"quotes":{"$delete":["BRK.B"]}}}""");
        var result = _vm.PatchSchemalessData(initial, patch, "later", "test");
        Assert.True(result.Valid);
        Assert.Equal(initial.GetRawText(), result.NextData.GetRawText());
        var routed = _vm.PatchSchemalessData(initial, Json("""{"$delete":["BRK.B"]}"""), "later", "test",
            new("missing/quotes", "merge"));
        Assert.True(routed.Valid);
        Assert.Equal(initial.GetRawText(), routed.NextData.GetRawText());

        var removed = _vm.PatchSchemalessData(initial, Json("""{"quotes":{"$delete":["BRK.B"]}}"""), "later", "test");
        Assert.True(removed.Valid);
        Assert.False(removed.NextData.GetProperty("quotes").TryGetProperty("BRK.B", out _));
    }

    [Theory]
    [InlineData("""{"quotes":[]}""", "expected record")]
    [InlineData("""{"quotes":{"":{"last":3}}}""", "invalid record key")]
    [InlineData("""{"quotes":{"0700.HK":{"last":"oops"}}}""", "expected finite number")]
    [InlineData("""{"quotes":{"$rename":[]}}""", "Unsupported patch operator")]
    [InlineData("""{"quotes":{"$delete":"BRK.B"}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":[1]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":[""]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":["_meta"]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":["__proto__"]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":["constructor"]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":["prototype"]}}""", "$delete")]
    [InlineData("""{"quotes":{"$delete":["$upsert"]}}""", "$delete")]
    [InlineData("""{"quotes":{"__proto__":{"last":3}}}""", "forbidden")]
    [InlineData("""{"quotes":{"_meta":{"last":3}}}""", "managed by the kernel")]
    [InlineData("""{"quotes":{"0700.HK":{"last":{"$delete":["k"]}}}}""", "$delete must target")]
    public void InvalidRecordPatchesLeaveDataByteIdentical(string patch, string message)
    {
        var policy = _vm.Compile(Schema);
        var initial = Patch(policy, Empty, Seed, "first").NextData;
        var result = Patch(policy, initial, patch, "second");
        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Message.Contains(message, StringComparison.Ordinal));
        Assert.Equal(initial.GetRawText(), result.NextData.GetRawText());
    }

    [Theory]
    [InlineData("t.record({})", "requires a schema node")]
    [InlineData("t.record(t.number()).default({'': 1})", "invalid record key")]
    [InlineData("t.record(t.number()).default({a: 'x'})", "expected finite number")]
    public void RecordSchemasAndDefaultsRejectInvalidDeclarations(string schema, string message)
    {
        var error = Assert.Throws<InvalidOperationException>(() => _vm.Compile($$"""
            export default { id: 'records', title: 'Records', data: { schema: t => ({ rates: {{schema}} }) } };
            """));
        Assert.Contains(message, error.Message);
    }

    private DataPatchValidationResult Patch(CompiledPolicy policy, JsonElement previous, string patch, string time,
        FlowDataIntoSpecDto? route = null) =>
        _vm.ValidateAndPatchData(policy, Empty, previous, Json(patch), [], time, "test", route);

    private static JsonElement Json(string json) => JsonSerializer.Deserialize<JsonElement>(json);
    private static string? UpdatedAt(JsonElement value) => value.GetProperty("_meta").GetProperty("updatedAt").GetString();
}
