using Perga.ReportDoc;

namespace Perga.Kernel;

internal static class ReportAuthoring
{
    internal const string LinkGuidance =
        "Prefer Markdown links such as `[Spec](docs/spec.md#L12-L20)` or `[README](README.md)`. " +
        "Resolve relative paths from the Track working directory and encode spaces in link destinations as `%20`. " +
        "For automatic links in plain text, use simple ASCII paths with a slash and a file extension, as in `docs/spec.md:12-20` or `./README.md`. " +
        "Use an explicit Markdown link for paths with spaces or punctuation such as `+`. " +
        "For Unicode paths such as `交付/报告.md`, use a Markdown link or put backticks around the full path. " +
        "Link to Tracks with `[Title](perga://track/<trackId>)` or `[Section](perga://track/<trackId>#<blockId>)`. " +
        "Use `#flow:<nodeId>` for a Flow node. Link to conversations with `[Conversation](perga://session/<sessionId>)`.";

    public static void Validate(ReportDocument document, ReportDocument? previousDocument = null)
    {
        var historical = previousDocument?.Blocks.Where(block => !IsAllowed(block.Kind))
            .ToDictionary(block => block.Id, StringComparer.Ordinal);
        foreach (var block in document.Blocks)
        {
            if (historical is not null && historical.TryGetValue(block.Id, out var previous))
            {
                if (previous.Rev == block.Rev && previous.HasSameContentAs(block))
                    continue;
                Reject(previous.Kind);
            }
            if (!IsAllowed(block.Kind))
                Reject(block.Kind);
        }
    }

    private static bool IsAllowed(ReportBlockKind kind) =>
        kind is ReportBlockKind.Prose or ReportBlockKind.Widget;

    private static void Reject(ReportBlockKind kind) =>
        throw KernelException.InvalidArgument(kind == ReportBlockKind.Task
            ? "Author tasks in flow.json and submit them with flow_commit."
            : $"Replace the retired Report block ({kind}) with Markdown prose or a perga-block widget.");
}
