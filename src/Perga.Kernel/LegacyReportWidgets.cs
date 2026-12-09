using System.Text.Json;
using System.Text.Json.Nodes;
using Perga.Contracts;
using Perga.ReportDoc;

namespace Perga.Kernel;

internal static class LegacyReportWidgets
{
    internal static ReportBlock UpgradeBlock(ReportBlock block, bool isMemory)
    {
        if (block.Kind != ReportBlockKind.Widget ||
            ReportWidgetValidator.ExtractPayload(block) is not { ValueKind: JsonValueKind.Object } payload ||
            !payload.TryGetProperty("use", out var use) || use.ValueKind != JsonValueKind.String ||
            !payload.TryGetProperty("view", out var view) || view.ValueKind != JsonValueKind.String)
            return block;

        if (view.GetString() is not { } name || !DataPath.IsValidSegment(name, DataPath.MaxPathLength - "val:".Length))
            return block;
        var widget = use.GetString();
        if (widget == "builtin:flow" && name != "flow")
            return block;

        var updated = JsonObject.Create(payload)!;
        updated.Remove("view");
        if (isMemory && widget == "./widgets/entries.html" && name is "pinned" or "topics")
            updated["use"] = "builtin:memory";
        if (widget != "builtin:flow")
            updated["from"] = $"val:{name}";
        return block with { Markdown = null, Payload = JsonSerializer.SerializeToElement(updated) };
    }

    internal static ReportDocument Normalize(ReportDocument document, bool isMemory)
    {
        ReportBlock[]? blocks = null;
        for (var i = 0; i < document.Blocks.Count; i++)
        {
            var original = document.Blocks[i];
            var normalized = UpgradeBlock(original, isMemory);
            if (!ReferenceEquals(original, normalized))
            {
                blocks ??= document.Blocks.ToArray();
                blocks[i] = normalized;
            }
        }

        return blocks is null ? document : document with { Blocks = blocks };
    }
}
