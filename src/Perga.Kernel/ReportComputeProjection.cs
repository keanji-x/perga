using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel.Internal;
using Perga.PolicyVm;

namespace Perga.Kernel;

internal static class ReportComputeProjection
{
    internal static (JsonElement? Computed, IReadOnlyList<TemplateViewDiagnostic> Diagnostics) Evaluate(
        IPolicyVm vm, CompiledPolicy? policy, string? source, TrackDto track, JsonElement templateData, JsonElement facts, JsonElement refs, CancellationToken ct, bool isMemory = false)
    {
        var template = policy is null ? null : isMemory
            ? vm.EvaluateMemoryCompute(policy, templateData, facts, track.TemplateInputs, refs, ct)
            : vm.EvaluateTemplateCompute(policy, templateData, facts, track.TemplateInputs, refs, ct);
        var local = source is null ? null : vm.EvaluateCompute(source, track.Data, facts, track.TemplateInputs, refs, ct);

        var diagnostics = new List<TemplateViewDiagnostic>();
        if (template?.Error is { } templateError)
            diagnostics.Add(new("$template_compute", templateError));
        if (local?.Error is { } localError)
            diagnostics.Add(new("$compute", localError));

        if (template?.Computed is not { } defaults)
            return (local?.Computed, diagnostics);
        if (local?.Computed is not { } overrides)
            return (defaults, diagnostics);

        var merged = defaults.EnumerateObject().ToDictionary(property => property.Name, property => property.Value, StringComparer.Ordinal);
        foreach (var property in overrides.EnumerateObject())
            merged[property.Name] = property.Value;
        return (JsonHelpers.ToElement(merged), diagnostics);
    }
}
