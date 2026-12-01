using System.Text.Json.Serialization;
using Perga.AgentKit.Internal;

namespace Perga.AgentKit;

public interface ISubprocessHandle : IAsyncDisposable
{
    int? ProcessId { get; }
    bool HasExited { get; }
    bool ShutdownConfirmed { get; }
    int? TryGetExitCode();
    // Check beforeWrite after acquiring the transport writer and before emitting any bytes.
    Task WriteLineAsync(string line, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite = null);
    ValueTask<string?> ReadStdoutLineAsync(CancellationToken ct);
    string GetStderrSummary();
    bool SendInterruptSignal();
}

public sealed record ShellEnvironmentOptions(
    [property: JsonPropertyName("bridgePath")] string BridgePath,
    [property: JsonPropertyName("preserveKeys")] IReadOnlyCollection<string> PreserveKeys);

public interface ISubprocessTransport
{
    bool IsLocal { get; }
    string TempDirectory => IsLocal ? Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())) : "/tmp";

    ISubprocessHandle StartInteractive(CommandInvocation invocation);
    ValueTask<ShellEnvironmentOptions?> GetShellEnvironmentAsync(
        IReadOnlyCollection<string> preserveKeys, CancellationToken ct) => ValueTask.FromResult<ShellEnvironmentOptions?>(null);
    string ResolveNodeExecutable(string? configuredExecutable, IReadOnlyDictionary<string, string>? environment);
    string ResolveBridgeScriptPath(string? configuredBridgeScriptPath);
    bool DirectoryExists(string path);
}

public sealed class LocalSubprocessTransport : ISubprocessTransport
{
    public static LocalSubprocessTransport Instance { get; } = new();
    private readonly Func<Task<string?>>? _resolveTerminalBridge;
    private readonly object _terminalBridgeLock = new();
    private Task<string?>? _terminalBridge;

    public LocalSubprocessTransport(Func<Task<string?>>? resolveTerminalBridge = null)
    {
        if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            _resolveTerminalBridge = resolveTerminalBridge;
    }

    public bool IsLocal => true;

    public ISubprocessHandle StartInteractive(CommandInvocation invocation) =>
        StdioSubprocess.Start(invocation);

    public async ValueTask<ShellEnvironmentOptions?> GetShellEnvironmentAsync(
        IReadOnlyCollection<string> preserveKeys, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (_resolveTerminalBridge is null) return null;
        Task<string?> resolution;
        lock (_terminalBridgeLock)
        {
            if (_terminalBridge is { IsCompleted: true } previous &&
                (!previous.IsCompletedSuccessfully || previous.Result is null))
                _terminalBridge = null;
            resolution = _terminalBridge ??= _resolveTerminalBridge();
        }
        var path = await resolution.WaitAsync(ct).ConfigureAwait(false);
        return path is null ? null : new ShellEnvironmentOptions(path, preserveKeys);
    }

    public string ResolveNodeExecutable(string? configuredExecutable, IReadOnlyDictionary<string, string>? environment) =>
        OarNodeResolver.ResolveNode24Executable(configuredExecutable, environment);

    public string ResolveBridgeScriptPath(string? configuredBridgeScriptPath)
    {
        if (string.IsNullOrWhiteSpace(configuredBridgeScriptPath))
            throw new InvalidOperationException("OAR bridge script path is not configured. Build tools/perga-oar-bridge or set PERGA_OAR_BRIDGE_SCRIPT.");
        var full = Path.GetFullPath(configuredBridgeScriptPath);
        if (!File.Exists(full))
            throw new FileNotFoundException($"OAR bridge script was not found at '{full}'.", full);
        return full;
    }

    public bool DirectoryExists(string path) => Directory.Exists(path);
}
