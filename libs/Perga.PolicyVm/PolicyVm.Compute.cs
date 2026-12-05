using System.Text;
using System.Text.Json;
using Jint;
using Jint.Native;
using Jint.Native.Function;
using Jint.Native.Object;
using Jint.Runtime.Descriptors;

namespace Perga.PolicyVm;

public sealed partial class PolicyVm
{
    public const int MaxComputeSourceBytes = 65_536;

    public ComputeEvaluationResult EvaluateCompute(
        string jsModuleSource, JsonElement data, JsonElement kernelSnapshot, JsonElement inputs)
    {
        if (string.IsNullOrWhiteSpace(jsModuleSource))
            return new(false, null, "Compute source must be non-empty.");
        if (Encoding.UTF8.GetByteCount(jsModuleSource) > MaxComputeSourceBytes)
            return new(false, null, $"Compute source exceeds {MaxComputeSourceBytes} UTF-8 bytes.");

        try
        {
            return ExecuteSandboxed("compute", () =>
            {
                using var engine = CreateSandboxedEngine();
                var dataJs = ParseJsJson(engine, NormalizeObjectJson(data).GetRawText());
                var budget = ResourceBudget.Create();
                HideDataMetadata(dataJs, 0, ref budget);
                var kernelJs = ParseJsJson(engine, NormalizeObjectJson(kernelSnapshot).GetRawText());
                var inputsJs = ParseJsJson(engine, NormalizeObjectJson(inputs).GetRawText());
                engine.Call(engine.Intrinsics.Object.Get("freeze"), [inputsJs]);

                const string moduleName = "track-compute";
                engine.Modules.Add(moduleName, jsModuleSource);
                var module = engine.Modules.Import(moduleName);
                if ((module.Get("default") as Function ?? module.Get("compute") as Function) is not { } compute)
                    return new ComputeEvaluationResult(false, null, "Compute must export a default or named compute function.");

                var result = engine.Call(compute, JsValue.Undefined, [dataJs, kernelJs, inputsJs]);
                if (result is not JsObject)
                    return new ComputeEvaluationResult(false, null, "Compute must return a JSON object.");

                return new ComputeEvaluationResult(true, TemplateSchemaExtractor.ExtractDataElement(result, strictJson: true), null);
            });
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException or ArgumentException or NotSupportedException)
        {
            return new(false, null, ex.Message);
        }
    }

    private static void HideDataMetadata(JsValue value, int depth, ref ResourceBudget budget)
    {
        if (value is not ObjectInstance obj)
            return;
        if (depth > ResourceBudget.MaxDepth)
            throw new InvalidOperationException("Compute data exceeds the maximum nesting depth.");

        foreach (var property in obj.GetOwnProperties().ToArray())
        {
            budget.ConsumeNode("compute data");
            if (property.Key.AsString() == "_meta")
                obj.DefineOwnProperty(property.Key, new PropertyDescriptor(property.Value.Value, writable: true, enumerable: false, configurable: true));
            HideDataMetadata(property.Value.Value, depth + 1, ref budget);
        }
    }
}
