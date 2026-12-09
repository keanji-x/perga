using System.Text.Json;

namespace Perga.PolicyVm.Tests;

public sealed class TemplateComputeTests
{
    private readonly PolicyVm _vm = new();
    private static readonly JsonElement EmptyKernel = Json("""{"tasks":{},"sessions":{}}""");

    [Fact]
    public void TemplateComputeReceivesEffectiveReadOnlyInputs()
    {
        var policy = _vm.Compile("""
            export default defineTemplate({
              id: "compute-with-inputs",
              title: "Compute with inputs",
              inputs: { label: { type: "string", default: "Default" } },
              data: { initial: { title: "Report" } },
              compute(data, kernel, inputs) {
                if (!Object.isFrozen(inputs) || typeof inputs.label !== "string")
                  throw new Error("Expected read-only effective inputs");
                return {
                  title: data.title,
                  stamp: data._meta.updatedAt,
                  keys: Object.keys(data),
                  label: inputs.label,
                  tasks: Object.keys(kernel.tasks),
                };
              }
            });
            """);

        var inputs = Json("""{"label":"Explicit"}""");
        var data = Json("""{"title":"Report","_meta":{"updatedAt":"yesterday"}}""");
        var kernel = Json("""{"tasks":{"review":{}}}""");
        var projected = _vm.EvaluateTemplateCompute(policy, data, kernel, inputs)!;
        Assert.True(projected.Ok, projected.Error);
        Assert.True(JsonElement.DeepEquals(
            Json("""{"title":"Report","stamp":"yesterday","keys":["title"],"label":"Explicit","tasks":["review"]}"""),
            projected.Computed!.Value));

        var withDefaults = _vm.EvaluateTemplateCompute(policy, data, EmptyKernel, Json("{}"))!;
        Assert.True(withDefaults.Ok, withDefaults.Error);
        Assert.Equal("Default", withDefaults.Computed!.Value.GetProperty("label").GetString());
    }

    [Fact]
    public void TemplateComputeRejectsNonJsonOutputAtProjectionTime()
    {
        var policy = _vm.Compile("""
            export default defineTemplate({
              id: "invalid-compute", title: "Invalid compute",
              compute: () => ({ invalid: () => null }),
            });
            """);
        var result = _vm.EvaluateTemplateCompute(policy, Json("{}"), EmptyKernel, Json("{}"))!;
        Assert.False(result.Ok);
        Assert.Null(result.Computed);
        Assert.NotEmpty(result.Error!);
    }

    [Theory]
    [InlineData("okr-loop", "krLedger", "builtin:table")]
    [InlineData("equity-research", "eventChronicle", "builtin:list")]
    public void ShippedTemplateInitialDataProjectsValidWidget(string template, string key, string use)
    {
        var policy = CompileBuiltin(template);
        var inputs = Json("{}");
        var initial = _vm.InitData(policy, inputs);
        var result = _vm.EvaluateTemplateCompute(policy, initial, EmptyKernel, inputs)!;
        Assert.True(result.Ok, result.Error);
        var payload = JsonSerializer.SerializeToElement(new { use, data = result.Computed!.Value.GetProperty(key) });
        Assert.True(WidgetPayloadValidator.TryValidatePayload(payload, out _, out var error), error);
    }

    [Fact]
    public void ComputeOmitsUndefinedObjectProperties()
    {
        var result = _vm.EvaluateCompute("export default () => ({ nested: { omitted: undefined, explicit: null } });",
            Json("{}"), EmptyKernel, Json("{}"));
        Assert.True(result.Ok, result.Error);
        Assert.True(JsonElement.DeepEquals(Json("""{"nested":{"explicit":null}}"""), result.Computed!.Value));
    }

    [Fact]
    public void EquityResearchPreservesV1TickerDataAndUsesCurrentInputsForCompute()
    {
        var policy = CompileBuiltin("equity-research");
        var oldData = Json("""
            {
              "ticker":"OLD",
              "valuation":{"unit":"$","targets":[]},
              "events":[{"id":"review","date":"2026-11-23","title":"Review","verdict":"beat","assign":"Reviewer",
                         "triggerAt":"After close","expects":[{"label":"Result","expected":"2","actual":"3","status":"beat"}]}]
            }
            """);
        var inputs = Json("""{"ticker":"NEW"}""");
        var fresh = _vm.InitData(policy, inputs);
        Assert.False(fresh.TryGetProperty("ticker", out _));

        var upgrade = _vm.ValidateAndPatchData(policy, inputs, oldData, Json("{}"), [],
            "2026-11-23T00:00:00Z", "template:upgrade");
        Assert.True(upgrade.Valid);
        Assert.True(JsonElement.DeepEquals(oldData, upgrade.NextData));

        var projected = _vm.EvaluateTemplateCompute(policy, upgrade.NextData, EmptyKernel, inputs)!;
        Assert.True(projected.Ok, projected.Error);
        Assert.Equal("NEW", projected.Computed!.Value.GetProperty("valuationAxis").GetProperty("ticker").GetString());
        var item = Assert.Single(projected.Computed!.Value.GetProperty("eventChronicle").GetProperty("items").EnumerateArray());
        Assert.Equal("超预期", item.GetProperty("badge").GetString());
        Assert.Equal("good", item.GetProperty("tone").GetString());
        Assert.Equal("Reviewer", item.GetProperty("meta").GetString());
        Assert.Equal("After close", item.GetProperty("subtitle").GetString());
        Assert.False(item.TryGetProperty("verdict", out _));
        var row = Assert.Single(item.GetProperty("table").GetProperty("rows").EnumerateArray());
        Assert.Equal("3", row.GetProperty("actual").GetString());
        Assert.Equal("good", row.GetProperty("status").GetProperty("tone").GetString());
    }

    [Fact]
    public void OkrLoopUsesTheGenericFourColumnTable()
    {
        var policy = CompileBuiltin("okr-loop");
        var inputs = Json("{}");
        var data = Json("""
            {"krs":[{"code":"KR1","label":"**Latency**","tag":"CI","current":"8 min","targetLabel":"≤ 8 min",
                     "status":"met","_meta":{"updatedAt":"2026-11-23T08:05:00Z"}}]}
            """);
        var projected = _vm.EvaluateTemplateCompute(policy, data, EmptyKernel, inputs)!;
        Assert.True(projected.Ok, projected.Error);
        var ledger = projected.Computed!.Value.GetProperty("krLedger");
        Assert.Equal(["Key Result", "当前", "目标", "更新时间"],
            ledger.GetProperty("columns").EnumerateArray().Select(column => column.GetProperty("label").GetString()));
        var row = Assert.Single(ledger.GetProperty("rows").EnumerateArray());
        Assert.True(row.GetProperty("result").GetProperty("markdown").GetBoolean());
        Assert.Equal("KR1", row.GetProperty("result").GetProperty("code").GetString());
        Assert.True(row.GetProperty("current").GetProperty("check").GetBoolean());
        Assert.Equal("good", row.GetProperty("current").GetProperty("tone").GetString());
        Assert.Equal("11-23 08:05", row.GetProperty("updatedAt").GetString());
    }

    [Theory]
    [InlineData("""{"quote":{"last":42.5,"label":"Live","tradeDate":"2026-12-06"}}""", 42.5, "€42.50", "Live")]
    [InlineData("""{"quote":{"last":42.5,"label":"","tradeDate":"2026-12-06"}}""", 42.5, "€42.50", "Local (2026-12-06)")]
    [InlineData("""{"quote":{"last":42.5,"tradeDate":"","asOf":"Latest close"}}""", 42.5, "€42.50", "Local (Latest close)")]
    [InlineData("""{"quote":{"last":42.5}}""", 42.5, "€42.50", "Local")]
    [InlineData("""{"quote":{"last":"42.5","label":"Ignored"}}""", 12, "€12.00", "Local")]
    [InlineData("{}", 12, "€12.00", "Local")]
    public void EquityResearchValuationAxisPrefersMountedQuotes(string refs, double value, string display, string label)
    {
        var policy = CompileBuiltin("equity-research");
        var data = Json("""{"valuation":{"unit":"€","targets":[],"currentPrice":12,"currentLabel":"Local"}}""");

        var projection = _vm.EvaluateTemplateCompute(policy, data, EmptyKernel, Json("""{"ticker":"TEST"}"""), refs: Json(refs))!;

        Assert.True(projection.Ok, projection.Error);
        var current = projection.Computed!.Value.GetProperty("valuationAxis").GetProperty("current");
        Assert.Equal(value, current.GetProperty("value").GetDouble());
        Assert.Equal(display, current.GetProperty("display").GetString());
        Assert.Equal(label, current.GetProperty("label").GetString());
    }

    private CompiledPolicy CompileBuiltin(string template)
    {
        var path = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../templates", template));
        return _vm.Compile(TemplateBundle.PackDirectory(path));
    }

    private static JsonElement Json(string text)
    {
        using var document = JsonDocument.Parse(text);
        return document.RootElement.Clone();
    }
}
