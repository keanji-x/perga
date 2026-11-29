using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Threading.Channels;

namespace Perga.Kernel;

public sealed record WorkspaceFileChange(long Rev);

public sealed class LocalWorkspaceFileWatcher(string directory, string? filename, string? missingTarget = null)
{
    private static readonly TimeSpan QuietPeriod = TimeSpan.FromMilliseconds(150);
    private static readonly TimeSpan MaxWait = TimeSpan.FromMilliseconds(500);

    public async IAsyncEnumerable<WorkspaceFileChange> WatchAsync(
        Func<Task> onReady, [EnumeratorCancellation] CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var changes = Channel.CreateBounded<byte>(1);
        var watchLost = new TaskCompletionSource();
        var filters = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime;
        if (filename is null || missingTarget is not null)
            filters |= NotifyFilters.DirectoryName;

        using var watcher = new FileSystemWatcher(directory)
        {
            IncludeSubdirectories = false,
            NotifyFilter = filters,
        };
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;

        bool Matches(string? name) => filename is null || string.Equals(name, filename, comparison);

        void OnChange(object sender, FileSystemEventArgs change)
        {
            if (Matches(change.Name))
                changes.Writer.TryWrite(0);
        }

        watcher.Changed += OnChange;
        watcher.Created += OnChange;
        watcher.Deleted += OnChange;
        watcher.Renamed += (_, change) =>
        {
            if (Matches(change.Name) || Matches(change.OldName))
                changes.Writer.TryWrite(0);
        };
        watcher.Error += (_, _) =>
        {
            watchLost.TrySetResult();
            changes.Writer.TryWrite(0);
        };
        watcher.EnableRaisingEvents = true;

        await onReady().ConfigureAwait(false);
        long rev = 0;
        while (!ct.IsCancellationRequested)
        {
            await changes.Reader.ReadAsync(ct).ConfigureAwait(false);
            await DebounceAsync(changes.Reader, ct).ConfigureAwait(false);
            yield return new WorkspaceFileChange(++rev);

            // Reconnect using the current path type after a lost watch or a folder recreation.
            if (watchLost.Task.IsCompleted || (missingTarget is not null && Directory.Exists(missingTarget)))
                yield break;
        }
    }

    private static async Task DebounceAsync(ChannelReader<byte> changes, CancellationToken ct)
    {
        var started = Stopwatch.GetTimestamp();
        using var quiet = CancellationTokenSource.CreateLinkedTokenSource(ct);
        try
        {
            while (MaxWait - Stopwatch.GetElapsedTime(started) is { Ticks: > 0 } remaining)
            {
                quiet.CancelAfter(remaining < QuietPeriod ? remaining : QuietPeriod);
                await changes.ReadAsync(quiet.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            // The burst went quiet or reached the maximum wait.
        }
    }
}
