namespace Perga.AgentKit;

public sealed record ProviderCommandOverride(
    string FileName,
    IReadOnlyDictionary<string, string>? Env = null);

public sealed record AgentRuntimeOptions
{
    public static readonly TimeSpan DefaultCompactionTimeout = TimeSpan.FromMinutes(2);

    public IReadOnlyDictionary<string, ProviderCommandOverride> ProviderOverrides { get; init; } =
        new Dictionary<string, ProviderCommandOverride>(StringComparer.OrdinalIgnoreCase);

    public IReadOnlyDictionary<string, string>? BaseEnvironment { get; init; }

    public string? NodeExecutablePath { get; init; }

    public string? BridgeScriptPath { get; init; }

    public TimeSpan ProbeTimeout { get; init; } = TimeSpan.FromSeconds(30);

    public TimeSpan ProbeCacheTtl { get; init; } = TimeSpan.FromSeconds(60);

    public TimeSpan HandshakeTimeout { get; init; } = TimeSpan.FromSeconds(30);

    public TimeSpan CompactionTimeout
    {
        get;
        init => field = value >= TimeSpan.FromMilliseconds(1) && value <= TimeSpan.FromMilliseconds(int.MaxValue)
            ? value
            : throw new ArgumentOutOfRangeException(nameof(CompactionTimeout), value,
                "OAR compaction timeout must be between 1 and 2147483647 milliseconds.");
    } = DefaultCompactionTimeout;

    public TimeProvider TimeProvider { get; init; } = TimeProvider.System;

    public ISubprocessTransport? SubprocessTransport { get; init; }
}
