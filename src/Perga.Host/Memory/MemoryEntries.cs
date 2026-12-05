using Perga.MemoryKit;

namespace Perga.Host.Memory;

internal sealed record MemoryTemplateEntryDto(string Ref, string Key, string Title, string Summary, bool Pinned,
    IReadOnlyList<string> Tags, IReadOnlyList<string> Sources, string Body, int SizeBytes, long UpdatedAtMs, string Etag);

internal sealed record MemoryMcpEntryMetaDto(string Ref, string Key, string Title, string Summary, bool Pinned,
    long UpdatedAtMs, string Etag);

internal sealed record MemoryMcpEntryDto(string Ref, string Key, string Title, string Summary, bool Pinned,
    string Body, int SizeBytes, long UpdatedAtMs, string Etag);

internal static class MemoryEntries
{
    internal static MemoryTemplateEntryDto ToTemplateDto(this MemoryEntry entry)
    {
        var meta = entry.Meta;
        return new(meta.Ref.ToString(), meta.Ref.Key, meta.Title, meta.Summary, meta.Pinned,
            meta.Tags, meta.Sources, entry.Body, entry.SizeBytes, meta.UpdatedAtMs, meta.Etag);
    }

    internal static MemoryMcpEntryMetaDto ToMcpDto(this MemoryEntryMeta meta) =>
        new(meta.Ref.ToString(), meta.Ref.Key, meta.Title, meta.Summary, meta.Pinned,
            meta.UpdatedAtMs, meta.Etag);

    internal static MemoryMcpEntryDto ToMcpDto(this MemoryEntry entry)
    {
        var meta = entry.Meta;
        return new(meta.Ref.ToString(), meta.Ref.Key, meta.Title, meta.Summary, meta.Pinned,
            entry.Body, entry.SizeBytes, meta.UpdatedAtMs, meta.Etag);
    }
}
