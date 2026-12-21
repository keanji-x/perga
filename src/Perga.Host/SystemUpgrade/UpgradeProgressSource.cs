using System.Text.Json;
using Perga.Contracts;
using Perga.Host.Configuration;
using Perga.VcsKit;

namespace Perga.Host.SystemUpgrade;

internal sealed class UpgradeProgressSource(PergaHostOptions options)
{
    public async Task<SystemUpgradeProgress?> ReadAsync(CancellationToken ct)
    {
        if (options.InstallationRoot is null)
            return null;

        var path = Path.Combine(options.InstallationRoot, "runtime", "upgrade-state.json");
        try
        {
            // The controller atomically replaces this file. Bound the read on the same open handle.
            await using var stream = WorkspaceFileReader.OpenRegularFileNoFollow(path);
            var length = stream.Length;
            if (length is 0 or > 1024 * 1024)
                return null;

            var bytes = new byte[length];
            await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
            var raw = JsonSerializer.Deserialize<SystemUpgradeProgress>(bytes, JsonSerializerOptions.Web);
            if (raw is null || !UpgradeReceiptSource.IsJobId(raw.JobId))
                return null;
            if (raw.Phase is not ("queued" or "staging" or "prepared" or "draining"
                or "stopping-host" or "activating" or "rolling-back" or "draining-rollback"))
                return null;

            return raw with
            {
                NewReleaseId = ReleaseManifest.IsReleaseId(raw.NewReleaseId) ? raw.NewReleaseId : null,
                Mode = raw.Mode is "reload" or "restart" ? raw.Mode : null
            };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or PlatformNotSupportedException)
        {
            // Progress is optional. Health checks must work even if it is unavailable.
            return null;
        }
    }
}
