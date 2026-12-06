using System.Text.Json;
using Perga.Kernel.Templates;
using Perga.PolicyVm;
using Perga.ReportDoc;

namespace Perga.Kernel;

internal static class ReportWidgetValidator
{
    internal static List<ReportDiagnosticDto> Diagnose(
        ReportDocument document,
        CompiledPolicy? policy,
        IPolicyVm vm,
        JsonElement inputs,
        ReportDocument? previous = null,
        bool rejectInvalidChanges = false,
        List<ReportLiveValueDiagnostics.Binding>? liveBindings = null)
    {
        var priorBlocks = previous?.Blocks.ToDictionary(block => block.Id, StringComparer.Ordinal);
        IReadOnlyList<string>? declaredViews = null;
        var viewsResolved = false;
        var diagnostics = new List<ReportDiagnosticDto>();

        foreach (var block in document.Blocks)
        {
            if (block.Kind != ReportBlockKind.Widget)
            {
                if (liveBindings is not null && block.Kind == ReportBlockKind.Prose && block.Markdown is { } markdown)
                    ReportLiveValueDiagnostics.CollectProse(block.Id, markdown, liveBindings);
                continue;
            }
            var isUnchanged = priorBlocks?.TryGetValue(block.Id, out var prior) == true &&
                              prior.HasSameContentAs(block);
            var payload = ExtractPayload(block);
            if (!WidgetPayloadValidator.TryValidatePayload(payload, out var use, out var view, out var error))
            {
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {error}");
                diagnostics.Add(new("error", "invalid_widget_payload", error, block.Id));
                continue;
            }

            if (liveBindings is not null && use == "builtin:table")
                ReportLiveValueDiagnostics.CollectTable(block.Id, payload!.Value, liveBindings);

            if (use == "builtin:memory" && policy?.TemplateId != MemoryTemplate.Id)
            {
                const string message = "builtin:memory is reserved for the Memory template.";
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {message}");
                diagnostics.Add(new("error", "reserved_widget", message, block.Id));
                continue;
            }

            if (policy is not null && !viewsResolved && view.Length != 0)
            {
                declaredViews = ResolveEffectiveViews(policy, vm, inputs);
                viewsResolved = true;
            }

            foreach (var (code, message) in WidgetPayloadValidator.ValidateReferences(use, view, declaredViews, policy?.WidgetAssets))
            {
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {message}");
                diagnostics.Add(new("warning", code, message, block.Id));
            }
        }

        return diagnostics;
    }

    internal static JsonElement? ExtractPayload(ReportBlock block)
    {
        if (block.Payload is { ValueKind: not JsonValueKind.Null and not JsonValueKind.Undefined } payload)
            return payload;
        if (string.IsNullOrWhiteSpace(block.Markdown))
            return null;
        try
        {
            using var doc = JsonDocument.Parse(block.Markdown);
            return doc.RootElement.Clone();
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static IReadOnlyList<string> ResolveEffectiveViews(CompiledPolicy policy, IPolicyVm vm, JsonElement inputs)
    {
        try
        {
            return vm.ResolveViewNames(policy, inputs);
        }
        catch (Exception ex) when (ex is InvalidOperationException or JsonException)
        {
            return policy.Manifest.ViewNames ?? [];
        }
    }
}
