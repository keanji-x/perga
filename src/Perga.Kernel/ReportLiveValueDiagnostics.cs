using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Contracts;
using Perga.Kernel.Templates;
using Perga.PolicyVm;

namespace Perga.Kernel;

internal static partial class ReportLiveValueDiagnostics
{
    private const string LinkPrefix = "perga://";
    internal sealed record Binding(string BlockId, string Destination, bool IsLink, bool RequiresArray = false)
    {
        internal string Root => Destination[IsLink ? LinkPrefix.Length : 0] switch
        {
            'v' => "val",
            'r' => "ref",
            _ => "data"
        };
    }

    internal static void CollectWidget(string blockId, JsonElement payload, List<Binding> bindings)
    {
        if (!payload.TryGetProperty("from", out var from))
            return;
        bindings.Add(new(blockId, from.GetString()!, IsLink: false, RequiresArray: payload.TryGetProperty("columns", out _)));
        if (!payload.TryGetProperty("summary", out var summary))
            return;
        foreach (var cell in summary.EnumerateObject())
        {
            if (cell.Value.ValueKind == JsonValueKind.Object)
                bindings.Add(new(blockId, cell.Value.GetProperty("from").GetString()!, IsLink: false));
        }
    }

    internal static void CollectProse(string blockId, string markdown, List<Binding> bindings)
    {
        var text = markdown.AsSpan();
        if (!ContainsLivePrefix(text))
            return;

        var start = 0;
        var fenceWidth = 0;
        var fenceQuoteDepth = 0;
        char fence = default;
        foreach (var range in text.Split('\n'))
        {
            var line = text[range].Trim();
            var leader = FenceLeader().Match(line.ToString());
            var quoteDepth = leader.Groups["prefix"].ValueSpan.Count('>');
            var run = leader.Groups["fence"].ValueSpan;
            var rest = line[leader.Length..];
            if (fenceWidth != 0 && quoteDepth >= fenceQuoteDepth)
            {
                if (quoteDepth == fenceQuoteDepth && run.Length >= fenceWidth && run[0] == fence &&
                    rest.IsEmpty && !leader.Groups["list"].Success)
                    fenceWidth = 0;
                start = range.End.Value + 1;
                continue;
            }

            fenceWidth = 0;
            var opensFence = !run.IsEmpty && (run[0] != '`' || !rest.Contains('`'));
            if (!opensFence && !rest.IsEmpty)
                continue;
            CollectInline(blockId, text[start..range.Start.Value], bindings);
            if (opensFence)
                (fence, fenceWidth, fenceQuoteDepth) = (run[0], run.Length, quoteDepth);
            start = range.End.Value + 1;
        }
        if (start < text.Length)
            CollectInline(blockId, text[start..], bindings);
    }

    [GeneratedRegex(@"\A(?<prefix>(?:>[ \t]*|(?<list>(?:[-+*]|[0-9]{1,9}[.)])[ \t]+))*)(?<fence>`{3,}|~{3,})?")]
    private static partial Regex FenceLeader();

    private const string LiveUrl = LinkPrefix + "(?:val|data|ref)/";
    private const string AngleUrl = "<(?<url>" + LiveUrl + @"[^\s<>`]*)>";

    [GeneratedRegex(@"`+|!?\[|\](?:\([ \t]*(?:" + AngleUrl +
        "|(?<url>" + LiveUrl + @"[^\s()<>\[\]`]*))\))?|" + AngleUrl, RegexOptions.NonBacktracking)]
    private static partial Regex InlineTokens();

    private static void CollectInline(string blockId, ReadOnlySpan<char> text, List<Binding> bindings)
    {
        if (!ContainsLivePrefix(text))
            return;

        var tokens = InlineTokens().Matches(text.ToString());
        var codeEnds = new int[tokens.Count];
        var nextByWidth = new Dictionary<int, int>();
        // Index matching backtick runs once so unmatched delimiters do not rescan the paragraph.
        for (var i = tokens.Count - 1; i >= 0; i--)
        {
            var token = tokens[i];
            if (token.ValueSpan[0] == '`')
            {
                codeEnds[i] = nextByWidth.GetValueOrDefault(token.Length, i);
                nextByWidth[token.Length] = i;
            }
        }
        var labels = new Stack<bool>();
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            switch (token.ValueSpan[0])
            {
                case '`':
                    i = codeEnds[i];
                    continue;
                case '[' or '!':
                    labels.Push(token.ValueSpan[0] == '!');
                    continue;
                case ']' when !labels.TryPop(out var image) || image:
                    continue;
            }
            if (token.Groups["url"] is { Success: true } url)
                bindings.Add(new(blockId, url.Value, IsLink: true));
        }
    }

    private static bool ContainsLivePrefix(ReadOnlySpan<char> text) =>
        text.Contains("perga://val/", StringComparison.Ordinal) ||
        text.Contains("perga://data/", StringComparison.Ordinal) ||
        text.Contains("perga://ref/", StringComparison.Ordinal);

    internal static void AppendWarnings(
        List<ReportDiagnosticDto> diagnostics, List<Binding> bindings, JsonElement data, TemplateViewsProjection? projection)
    {
        var computeError = projection?.Diagnostics.FirstOrDefault(item => item.View == "$compute")?.Message;
        var templateError = projection?.Diagnostics.FirstOrDefault(item => item.View == "$template_compute")?.Message;
        var emitted = new HashSet<(string BlockId, string Code, string Destination)>();
        foreach (var binding in bindings)
        {
            var destination = binding.Destination;
            var root = binding.Root;
            var prefixLength = root.Length + 1 + (binding.IsLink ? LinkPrefix.Length : 0);
            var reference = destination[prefixLength..];
            var queryStart = binding.IsLink ? reference.IndexOf('?') : -1;
            var path = queryStart >= 0 ? reference[..queryStart] : reference;
            var query = queryStart >= 0 ? reference[queryStart..] : string.Empty;
            var validPath = binding.IsLink
                ? DataPath.TryParseReadablePath(path, out var keys)
                : WidgetPayloadValidator.TryParseBindingPath(root, path, out keys);
            if (!validPath ||
                (binding.IsLink && (destination.Contains('#') || (queryStart >= 0 && !HasValidQuery(query[1..])))))
            {
                if (emitted.Add((binding.BlockId, "invalid_live_value", destination)))
                    diagnostics.Add(new("warning", "invalid_live_value", $"Invalid live value link '{destination}'.", binding.BlockId));
                continue;
            }

            var problem = Resolve(data, projection, root, keys, path, binding.RequiresArray, computeError, templateError);
            if (problem is null || !emitted.Add((binding.BlockId, "unresolved_live_value", destination)))
                continue;

            var slashPath = path.Replace('.', '/');
            if (slashPath != path && DataPath.TryParseReadablePath(slashPath, out var slashKeys) &&
                Resolve(data, projection, root, slashKeys, slashPath, binding.RequiresArray, computeError, templateError) is null)
                problem += $" Paths use '/' separators. Did you mean '{destination[..prefixLength]}{slashPath}{query}'?";
            diagnostics.Add(new("warning", "unresolved_live_value", $"Could not resolve '{destination}'. {problem}", binding.BlockId));
        }
    }

    private static bool HasValidQuery(string query)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var pair in query.Split('&'))
        {
            var parts = pair.Split('=', 2);
            if (parts.Length != 2)
                return false;
            var name = WebUtility.UrlDecode(parts[0]);
            var value = WebUtility.UrlDecode(parts[1]);
            if (name is not ("fmt" or "sign" or "tone") || !seen.Add(name) ||
                !WidgetPayloadValidator.IsValidLiveValueDisplayOption(name == "fmt" ? "format" : name, value))
                return false;
        }
        return true;
    }

    private static string? Resolve(
        JsonElement data, TemplateViewsProjection? projection, string root, string[] keys, string path, bool requiresArray,
        string? computeError, string? templateError)
    {
        if (root == "ref")
        {
            var mount = projection?.Mounts?.FirstOrDefault(item => item.Name == keys[0]);
            if (mount is null)
                return $"Mount '{keys[0]}' was not found.";
            if (mount.Status != TrackMountStatus.Ready)
                return mount.Diagnostic ?? $"Mount '{mount.Name}' is unavailable.";
        }

        var source = root switch { "val" => projection?.Computed, "ref" => projection?.Refs, _ => data };
        if (source is not { } snapshot || !TrackMountProjection.TryResolvePath(snapshot, keys, out var value))
            return (root == "val" ? computeError ?? templateError : null) ?? $"Value not found at {root}:{path}.";
        return requiresArray && value.ValueKind != JsonValueKind.Array ? $"Expected an array at {root}:{path}." : null;
    }
}
