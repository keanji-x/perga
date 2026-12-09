using System.Text.Json;
using System.Text.Json.Nodes;
using Perga.ReportDoc;

namespace Perga.Kernel;

internal static class ReportBlockSelection
{
    internal static IReadOnlyList<string> CollectOrderedSections(IReadOnlyList<ReportBlock> blocks)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var sections = new List<string>();
        foreach (var block in blocks)
        {
            if (!string.IsNullOrWhiteSpace(block.SectionH1) && seen.Add(block.SectionH1))
                sections.Add(block.SectionH1);
        }

        return sections;
    }

    internal static IReadOnlyList<ReportBlock> FilterBlocks(
        IReadOnlyList<ReportBlock> blocks, string? sectionH1, IReadOnlySet<string>? blockIds)
    {
        IEnumerable<ReportBlock> selected = blocks;
        if (sectionH1 is not null)
            selected = selected.Where(block => string.Equals(block.SectionH1, sectionH1, StringComparison.OrdinalIgnoreCase));
        if (blockIds is not null)
            selected = selected.Where(block => blockIds.Contains(block.Id));
        return selected.ToArray();
    }

    internal static JsonElement? ProjectValues(JsonElement? source, IReadOnlyCollection<string> paths)
    {
        if (source is not { ValueKind: JsonValueKind.Object } root || paths.Count == 0)
            return null;

        var projected = ProjectObject(root, paths);
        return projected.Count == 0 ? null : JsonSerializer.SerializeToElement(projected);
    }

    private static JsonObject ProjectObject(JsonElement source, IEnumerable<string> paths)
    {
        var result = new JsonObject();
        foreach (var group in GroupPaths(paths))
            if (source.TryGetProperty(group.Key, out var property) && TryProject(property, group, out var value))
                result[group.Key] = value;
        return result;
    }

    private static bool TryProject(JsonElement source, IEnumerable<string> paths, out JsonNode? value)
    {
        if (paths.Contains(""))
        {
            value = JsonNode.Parse(source.GetRawText());
            return true;
        }

        if (source.ValueKind == JsonValueKind.Object)
        {
            var projected = ProjectObject(source, paths);
            value = projected;
            return projected.Count > 0;
        }

        if (source.ValueKind == JsonValueKind.Array)
        {
            var projected = new JsonArray();
            foreach (var group in GroupPaths(paths))
            {
                if (!int.TryParse(group.Key, out var index) || index < 0 || index >= source.GetArrayLength() ||
                    index.ToString(System.Globalization.CultureInfo.InvariantCulture) != group.Key ||
                    !TryProject(source[index], group, out var item))
                    continue;

                while (projected.Count <= index)
                    projected.Add((JsonNode?)null);
                projected[index] = item;
            }
            value = projected;
            return projected.Count > 0;
        }

        value = null;
        return false;
    }

    private static IEnumerable<IGrouping<string, string>> GroupPaths(IEnumerable<string> paths) =>
        paths.Select(path => path.Split('/', 2))
            .GroupBy(parts => parts[0], parts => parts.Length == 1 ? "" : parts[1], StringComparer.Ordinal);
}
