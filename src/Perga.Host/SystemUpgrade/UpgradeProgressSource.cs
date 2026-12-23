using System.Text.Json;
using Perga.Contracts;
using Perga.Host.Configuration;
using Perga.VcsKit;

namespace Perga.Host.SystemUpgrade;

internal sealed class UpgradeProgressSource(PergaHostOptions options)
{
    public async Task<(SystemUpgradeProgress? Progress, SystemUpgradeReceipt? Receipt)> ReadAsync(CancellationToken ct)
    {
        if (options.InstallationRoot is null)
            return default;

        var runtime = Path.Combine(options.InstallationRoot, "runtime");
        var raw = await ReadSnapshotAsync<SystemUpgradeProgress>(Path.Combine(runtime, "upgrade-state.json"), ct);
        if (raw is null || !UpgradeReceiptSource.IsJobId(raw.JobId))
            return default;

        // finish() writes the receipt first. An interruption can leave the old active phase on disk.
        var receipt = await ReadSnapshotAsync<SystemUpgradeReceipt>(Path.Combine(runtime, "upgrade-result.json"), ct);
        if (receipt?.JobId == raw.JobId && UpgradeReceiptSource.IsValid(receipt))
            return (null, UpgradeReceiptSource.Sanitized(receipt) with { NotifyTrackId = null });
        if (raw.Phase is not ("queued" or "staging" or "prepared" or "draining" or "stopping-host"
            or "activating" or "rolling-back" or "draining-rollback" or "restoring-database"))
            return default;

        return (raw with
        {
            NewReleaseId = ReleaseManifest.IsReleaseId(raw.NewReleaseId) ? raw.NewReleaseId : null,
            Mode = raw.Mode is "reload" or "restart" ? raw.Mode : null
        }, null);
    }

    private static async Task<T?> ReadSnapshotAsync<T>(string path, CancellationToken ct) where T : class
    {
        try
        {
            // The controller atomically replaces this file. Bound the read on the same open handle.
            await using var stream = WorkspaceFileReader.OpenRegularFileNoFollow(path);
            var length = stream.Length;
            if (length is 0 or > 1024 * 1024)
                return null;

            var bytes = new byte[length];
            await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
            return JsonSerializer.Deserialize<T>(bytes, JsonSerializerOptions.Web);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException
            or ArgumentException or PlatformNotSupportedException)
        {
            // Progress is optional. Health checks must work even if it is unavailable.
            return null;
        }
    }
}
