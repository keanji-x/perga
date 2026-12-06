using System.Text;
using System.Text.Json;
using Jint;
using Jint.Native;
using Jint.Native.Function;
using Jint.Native.Object;
using Jint.Runtime;

namespace Perga.PolicyVm;

public sealed partial class PolicyVm
{
    public const int MaxComputeSourceBytes = 65_536;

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
                var dataJs = PrepareSandboxedData(engine, data);
                var kernelJs = ParseJsJson(engine, NormalizeObjectJson(kernelSnapshot).GetRawText());
                var inputsJs = ParseJsJson(engine, NormalizeObjectJson(inputs).GetRawText());
                var refsJs = PrepareSandboxedData(engine, refs, freeze: true);
                engine.Call(engine.Intrinsics.Object.Get("freeze"), [inputsJs]);

                const string moduleName = "track-compute";
                engine.Modules.Add(moduleName, jsModuleSource);
                var module = engine.Modules.Import(moduleName);
                if ((module.Get("default") as Function ?? module.Get("compute") as Function) is not { } compute)
                    return new ComputeEvaluationResult(false, null, "Compute must export a default or named compute function.");

                var result = engine.Call(compute, JsValue.Undefined, [dataJs, kernelJs, inputsJs, refsJs]);
                if (result is not JsObject)
                    return new ComputeEvaluationResult(false, null, "Compute must return a JSON object.");

                return new ComputeEvaluationResult(true, TemplateSchemaExtractor.ExtractDataElement(result, strictJson: true), null);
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
}
