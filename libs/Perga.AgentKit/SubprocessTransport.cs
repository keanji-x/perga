using System.ComponentModel;
using System.Diagnostics;
using Perga.AgentKit.Internal;
using Perga.Processes;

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

public interface ISubprocessTransport
{
    bool IsLocal { get; }
    string TempDirectory => IsLocal ? Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath())) : "/tmp";

    ISubprocessHandle StartInteractive(CommandInvocation invocation);
    CommandInvocation PrepareSessionLaunch(CommandInvocation invocation, IReadOnlyCollection<string> preservedEnvironment) => invocation;
    string ResolveNodeExecutable(string? configuredExecutable, IReadOnlyDictionary<string, string>? environment);
    string ResolveBridgeScriptPath(string? configuredBridgeScriptPath);
    bool DirectoryExists(string path);
}

public sealed class LocalSubprocessTransport : ISubprocessTransport
{
    public static LocalSubprocessTransport Instance { get; } = new();
    private readonly Func<string?>? _resolveTerminalBridge;

    public LocalSubprocessTransport(Func<string?>? resolveTerminalBridge = null)
    {
        _resolveTerminalBridge = resolveTerminalBridge;
    }

    public bool IsLocal => true;

    public ISubprocessHandle StartInteractive(CommandInvocation invocation) =>
        StdioSubprocess.Start(invocation);

    public CommandInvocation PrepareSessionLaunch(CommandInvocation invocation, IReadOnlyCollection<string> preservedEnvironment)
    {
        var bridge = OperatingSystem.IsLinux() || OperatingSystem.IsMacOS()
            ? ResolveShellAgent(_resolveTerminalBridge?.Invoke()) : null;
        return bridge is null ? invocation : invocation.WithWorkspaceShell(bridge, preservedEnvironment);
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

    private static string? ResolveShellAgent(string? bridgePath)
    {
        if (bridgePath is null) return null;
        var start = new ProcessStartInfo(bridgePath)
        {
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.ArgumentList.Add("shell-agent");
        start.ArgumentList.Add("--help");
        ChildProcessEnvironment.Apply(start, ChildProcessEnvironment.Capture());
        try
        {
            using var process = Process.Start(start);
            if (process is null) return null;
            if (process.WaitForExit(2000)) return process.ExitCode == 0 ? bridgePath : null;
            process.Kill(entireProcessTree: true);
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
        {
            // A missing or old bridge must not prevent an Agent from starting.
        }
        return null;
    }
}
