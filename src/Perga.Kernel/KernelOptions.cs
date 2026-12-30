namespace Perga.Kernel;

public sealed record KernelOptions
{
    public SystemUpgrade.DispatchAdmission DispatchAdmission { get; init; } = new();
    public string Version { get; init; } = "1.0.0";
    public string? TemplatesDirectory { get; init; }
    public string? DataDir { get; init; }
    public string WorkspacesRootDirectory { get; init; } = Path.Combine(Path.GetTempPath(), "perga-workspaces");
    public string DefaultProvider { get; init; } = "codex";
    public string? DefaultModel { get; init; }
    public int MaxConsecutivePeerMessages { get; init; } = 12;
    public int MaxSessionSpawnDepth { get; init; } = 2;
    public int MaxTrackSpawnDepth { get; init; } = 8;
    public string DefaultWorkspaceDriver { get; init; } = "direct";
    public TimeSpan ActorIdleTimeout { get; init; } = TimeSpan.FromMinutes(10);
    public TimeSpan SessionIdleTimeout { get; init; } = TimeSpan.FromMinutes(15);
    public TimeSpan ActorEvictionSweepInterval { get; init; } = TimeSpan.FromMinutes(1);
    public double AutoCompactionThreshold { get; init; } = 0.80;
    public string McpBaseUri { get; init; } = "http://127.0.0.1:5000";
    public bool DispatchWakesInBackground { get; init; } = false;
    public int DefaultHookTimeoutSecs { get; init; } = 300;
    public static readonly TimeSpan DefaultProviderCancelDispatchGrace = TimeSpan.FromSeconds(2);
    public static readonly TimeSpan DefaultProviderTerminalStopGrace = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan DefaultActiveTurnWakeSteerDelay = TimeSpan.FromSeconds(10);
    public TimeSpan ActiveTurnWakeSteerDelay
    {
        get;
        init => field = value == Timeout.InfiniteTimeSpan || value >= TimeSpan.Zero && value <= MaxTimerDelay
            ? value : DefaultActiveTurnWakeSteerDelay;
    } = DefaultActiveTurnWakeSteerDelay;

    public TimeSpan SessionStartupTimeout
    {
        get;
        init => field = NormalizeStopGrace(value, MaxTimerDelay, TimeSpan.FromSeconds(30));
    } = TimeSpan.FromSeconds(30);
    public TimeSpan SessionCompactionTimeout
    {
        get;
        init => field = NormalizeStopGrace(value, MaxTimerDelay, TimeSpan.FromSeconds(60));
    } = TimeSpan.FromSeconds(60);

    internal static readonly TimeSpan SessionResumeTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan MaxTimerDelay = TimeSpan.FromMilliseconds(uint.MaxValue - 1);

    public TimeSpan ProviderCancelDispatchGrace
    {
        get;
        init => field = NormalizeStopGrace(value, MaxTimerDelay - SessionResumeTimeout, DefaultProviderCancelDispatchGrace);
    } = DefaultProviderCancelDispatchGrace;

    public TimeSpan ProviderTerminalStopGrace
    {
        get;
        init => field = NormalizeStopGrace(value, MaxTimerDelay, DefaultProviderTerminalStopGrace);
    } = DefaultProviderTerminalStopGrace;

    private static TimeSpan NormalizeStopGrace(TimeSpan value, TimeSpan max, TimeSpan fallback) =>
        value >= TimeSpan.FromMilliseconds(1) && value <= max ? value : fallback;
}
