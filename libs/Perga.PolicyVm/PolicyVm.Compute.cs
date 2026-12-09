using System.Text;
using System.Text.Json;
using Jint;
using Jint.Native;
using Jint.Native.Function;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Descriptors;

namespace Perga.PolicyVm;

public sealed partial class PolicyVm
{
    public const int MaxComputeSourceBytes = 65_536;

    private const int MaxTemplateComputeNodes = 32_768;

    public ComputeEvaluationResult EvaluateCompute(
        string jsModuleSource, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs = default, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(jsModuleSource))
            return new(false, null, "Compute source must be non-empty.");
        if (Encoding.UTF8.GetByteCount(jsModuleSource) > MaxComputeSourceBytes)
            return new(false, null, $"Compute source exceeds {MaxComputeSourceBytes} UTF-8 bytes.");

        try
        {
            return ExecuteSandboxed("compute", () =>
            {
                using var engine = CreateSandboxedEngine(ct: ct);
                var args = PrepareComputeArguments(engine, data, kernelSnapshot,
                    ParseJsJson(engine, NormalizeObjectJson(inputs).GetRawText()), refs, maxDataNodes: null);
                const string moduleName = "track-compute";
                engine.Modules.Add(moduleName, jsModuleSource);
                var module = engine.Modules.Import(moduleName);
                if ((module.Get("default") as Function ?? module.Get("compute") as Function) is not { } compute)
                    return new ComputeEvaluationResult(false, null, "Compute must export a default or named compute function.");

                return RunCompute(engine, compute, args, ResourceBudget.MaxNodes);
            });
        }
        catch (ExecutionCanceledException ex) when (ct.IsCancellationRequested)
        {
            throw new OperationCanceledException("Template sandbox execution was canceled.", ex, ct);
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or ArgumentException or NotSupportedException)
        {
            return new(false, null, ex.Message);
        }
    }

    public ComputeEvaluationResult? EvaluateTemplateCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs = default, CancellationToken ct = default) =>
        EvaluateTemplateCompute(policy, data, kernelSnapshot, inputs, refs, ct, limitCatalogSize: true);

    ComputeEvaluationResult? IPolicyVm.EvaluateMemoryCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs, CancellationToken ct) =>
        EvaluateTemplateCompute(policy, data, kernelSnapshot, inputs, refs, ct, limitCatalogSize: policy.TemplateId != "memory");

    private static ComputeEvaluationResult? EvaluateTemplateCompute(
        CompiledPolicy policy, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs,
        JsonElement refs, CancellationToken ct, bool limitCatalogSize)
    {
        ct.ThrowIfCancellationRequested();
        if (!policy.Manifest.HasCompute)
            return null;

        int? maxNodes = limitCatalogSize ? MaxTemplateComputeNodes : null;
        try
        {
            return EvaluateWithEffectiveDefinition<ComputeEvaluationResult?>(policy, inputs, "template compute",
                (engine, _, def, jsInputs, _) =>
                {
                    if (def.Get("compute") is Function compute)
                    {
                        var args = PrepareComputeArguments(engine, data, kernelSnapshot, jsInputs, refs, maxNodes);
                        return RunCompute(engine, compute, args, maxNodes, limitCatalogSize);
                    }

                    if (!policy.AllowLegacyViews || def.Get("report") is not ObjectInstance report ||
                        report.Get("views") is not ObjectInstance views)
                        return null;

                    var legacyArgs = PrepareComputeArguments(engine, data, kernelSnapshot, jsInputs, refs, maxNodes);
                    var result = new JsObject(engine);
                    foreach (var property in views.GetOwnProperties())
                    {
                        if (property.Value.Value is not Function legacyView)
                            continue;
                        var value = engine.Call(legacyView, views, legacyArgs);
                        result.DefineOwnProperty(property.Key,
                            new PropertyDescriptor(value, writable: true, enumerable: true, configurable: true));
                    }
                    return ExtractComputed(result, maxNodes, limitCatalogSize);
                }, ct);
        }
        catch (ExecutionCanceledException ex) when (ct.IsCancellationRequested)
        {
            throw new OperationCanceledException("Template sandbox execution was canceled.", ex, ct);
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or ArgumentException or NotSupportedException)
        {
            return new(false, null, ex.Message);
        }
    }

    private static JsValue[] PrepareComputeArguments(
        Engine engine, JsonElement data, JsonElement kernelSnapshot, JsValue inputs, JsonElement refs, int? maxDataNodes)
    {
        var dataJs = PrepareSandboxedData(engine, data, maxNodes: maxDataNodes);
        var kernelJs = ParseJsJson(engine, NormalizeObjectJson(kernelSnapshot).GetRawText());
        engine.Call(engine.Intrinsics.Object.Get("freeze"), [inputs]);
        return [dataJs, kernelJs, inputs, PrepareSandboxedData(engine, refs, freeze: true)];
    }

    private static ComputeEvaluationResult RunCompute(
        Engine engine, Function compute, JsValue[] args, int? maxNodes, bool limitStringSize = true) =>
        ExtractComputed(engine.Call(compute, JsValue.Undefined, args), maxNodes, limitStringSize);

    private static ComputeEvaluationResult ExtractComputed(JsValue result, int? maxNodes, bool limitStringSize) =>
        result is JsObject
            ? new(true, TemplateSchemaExtractor.ExtractDataElement(result,
                strictJson: true, maxNodes: maxNodes, limitStringSize: limitStringSize), null)
            : new(false, null, "Compute must return a JSON object.");
}
