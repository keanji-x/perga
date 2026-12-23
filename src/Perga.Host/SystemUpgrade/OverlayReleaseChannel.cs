using System.Text;
using System.Text.Json;
using Perga.Contracts;
using Perga.Kernel;

namespace Perga.Host.SystemUpgrade;

internal sealed class UpgradeStatusUnknownException() : Exception("Could not confirm the update status.");

/// <summary>One private request/reply stream to the managed launcher, before PID isolation.</summary>
public sealed class OverlayReleaseChannel : IDisposable
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly TextReader? _reader;
    private readonly TextWriter? _writer;
    private volatile bool _broken;

    internal bool IsOverlay { get; }
    internal string? UnavailableReason => IsOverlay && (_reader is null || _writer is null || _broken)
        ? "Ask your administrator to update the deployment tools and restart Perga." : null;

    internal OverlayReleaseChannel(bool overlay, TextReader? reader = null, TextWriter? writer = null)
    {
        IsOverlay = overlay;
        _reader = reader;
        _writer = writer;
    }

    internal static OverlayReleaseChannel Capture()
    {
        // Capture before OverlayMountClient consumes the marker, and before any child starts.
        if (!OperatingSystem.IsLinux() || Environment.GetEnvironmentVariable("PERGA_OVERLAYFS_ROOT") is null)
            return new(false);
        var read = LauncherPipes.TakeDescriptor("PERGA_RELEASE_READ_FD");
        var write = LauncherPipes.TakeDescriptor("PERGA_RELEASE_WRITE_FD");
        if (read is null || write is null || !LauncherPipes.ProtectProcess())
        {
            read?.Dispose();
            write?.Dispose();
            return new(true);
        }
        return new(true, new StreamReader(new FileStream(read, FileAccess.Read)),
            new StreamWriter(new FileStream(write, FileAccess.Write), new UTF8Encoding(false)) { AutoFlush = true });
    }

    internal async Task<SystemUpgradeHandoff> SubmitAsync(string tag, string sha256, bool restartTermBridge,
        CancellationToken ct)
    {
        if (!await _gate.WaitAsync(0, ct).ConfigureAwait(false))
            throw KernelException.Conflict("An update is already starting.");
        try
        {
            if (UnavailableReason is { } reason) throw KernelException.Conflict(reason);
            var request = JsonSerializer.Serialize(new { tag, sha256, restartTermBridge });
            await _writer!.WriteLineAsync(request).WaitAsync(ct).ConfigureAwait(false);
            var line = await _reader!.ReadLineAsync().WaitAsync(ct).ConfigureAwait(false);
            var reply = JsonSerializer.Deserialize<Reply>(line ?? "", JsonSerializerOptions.Web);
            if (reply?.Error is { } error) throw DeploymentError(error);
            if (reply is null || !UpgradeReceiptSource.IsJobId(reply.JobId)) throw new InvalidDataException();
            return new(reply.JobId!, "queued");
        }
        catch (Exception e) when (e is IOException or InvalidDataException or JsonException or OperationCanceledException)
        {
            // Never pair a late reply with the next request. The worker may already be running.
            _broken = true;
            throw new UpgradeStatusUnknownException();
        }
        finally { _gate.Release(); }
    }

    internal const string LaunchFailed = "The update service could not start. Your current version is still running.";
    internal static Exception DeploymentError(string? error) => error switch
    {
        LaunchFailed => KernelException.Conflict(LaunchFailed),
        "Could not confirm the update status." => new UpgradeStatusUnknownException(),
        _ => KernelException.Conflict("The deployment controller declined the update.")
    };

    private sealed record Reply(string? JobId, string? Error);

    public void Dispose()
    {
        _reader?.Dispose();
        _writer?.Dispose();
        _gate.Dispose();
    }
}
