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
        ReportDocument? previous = null,
        bool rejectInvalidChanges = false,
        List<ReportLiveValueDiagnostics.Binding>? liveBindings = null)
    {
        var priorBlocks = previous?.Blocks.ToDictionary(block => block.Id, StringComparer.Ordinal);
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
            if (!WidgetPayloadValidator.TryValidatePayload(payload, out var use, out var error))
            {
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {error}");
                diagnostics.Add(new("error", "invalid_widget_payload", error, block.Id));
                continue;
            }

            if (liveBindings is not null && use != "builtin:memory")
                ReportLiveValueDiagnostics.CollectWidget(block.Id, payload!.Value, liveBindings);

            if (use == "builtin:memory" && policy?.TemplateId != MemoryTemplate.Id)
            {
                const string message = "builtin:memory is reserved for the Memory template.";
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {message}");
                diagnostics.Add(new("error", "reserved_widget", message, block.Id));
                continue;
            }

            if (WidgetPayloadValidator.GetMissingAssetError(use, policy?.WidgetAssets) is { } assetError)
            {
                if (rejectInvalidChanges && !isUnchanged)
                    throw KernelException.InvalidArgument($"Widget '{block.Id}': {assetError}");
                diagnostics.Add(new("warning", "missing_widget_asset", assetError, block.Id));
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
}
