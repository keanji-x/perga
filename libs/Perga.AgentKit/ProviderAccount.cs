namespace Perga.AgentKit;

/// <summary>Only the stable route is persisted. Directory selection is local to the execution target.</summary>
public sealed record ProviderAccount
{
    public string Route { get; }
    internal string Variable { get; }
    internal string Directory { get; }

    public ProviderAccount(string route, string directory)
    {
        Route = AgentRuntime.NormalizeProviderName(route);
        var provider = BaseProvider(Route);
        if (provider == Route || Route.Length == provider.Length + 1 ||
            Route[(provider.Length + 1)..].Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_'))
            throw new ArgumentException("Expected codex@name or agy@name (letters, digits, '-' and '_').", nameof(route));

        if (string.IsNullOrWhiteSpace(directory) || directory != directory.Trim())
            throw new ArgumentException("Account directory is required.", nameof(directory));
        if (provider == "codex" && !Path.IsPathFullyQualified(directory))
            throw new ArgumentException("CODEX_HOME must be an absolute path.", nameof(directory));
        if (provider == "acp:antigravity" && (directory is "." or ".." || directory.Contains('/') || directory.Contains('\\')))
            throw new ArgumentException("AGY requires a directory name under the execution user's home.", nameof(directory));

        Variable = provider == "codex" ? "CODEX_HOME" : "GEMINI_HOME";
        Directory = directory;
    }

    public static string? NormalizeRoute(string provider)
    {
        var separator = provider.IndexOf('@');
        if (separator <= 0) return null;
        var family = provider[..separator].ToLowerInvariant() switch
        {
            "agy" or "antigravity" or "acp:antigravity" => "acp:antigravity",
            "codex" => "codex",
            _ => null
        };
        return family is null ? null : family + provider[separator..].ToLowerInvariant();
    }

    public static string BaseProvider(string normalized) =>
        normalized.StartsWith("codex@", StringComparison.OrdinalIgnoreCase) ? "codex" :
        normalized.StartsWith("acp:antigravity@", StringComparison.OrdinalIgnoreCase) ? "acp:antigravity" :
        normalized;
}
