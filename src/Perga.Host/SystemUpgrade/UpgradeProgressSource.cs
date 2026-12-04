using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Contracts;
using Perga.Host.Configuration;

namespace Perga.Host.SystemUpgrade;

public interface ISystemUpgradeProgressSource
{
    Task<SystemUpgradeProgress?> ReadAsync(CancellationToken ct);
}

public sealed partial class UpgradeProgressSource(PergaHostOptions options) : ISystemUpgradeProgressSource
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z")]
    private static partial Regex JobIdPattern();

    private sealed record RawUpgradeState(string? JobId, string? Phase, string? NewReleaseId, string? Mode);

    public async Task<SystemUpgradeProgress?> ReadAsync(CancellationToken ct)
    {
        if (options.InstallationRoot is null)
            return null;

        var path = Path.Combine(options.InstallationRoot, "runtime", "upgrade-state.json");
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length > 1024 * 1024 || info.LinkTarget is not null)
                return null;
            if ((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) != 0)
                return null;

            var raw = JsonSerializer.Deserialize<RawUpgradeState>(
                await File.ReadAllTextAsync(path, ct).ConfigureAwait(false), JsonOptions);
            if (raw is null || string.IsNullOrEmpty(raw.JobId) || !JobIdPattern().IsMatch(raw.JobId))
                return null;
            if (raw.Phase is not ("queued" or "staging" or "prepared" or "draining"
                or "stopping-host" or "activating" or "rolling-back" or "draining-rollback"))
                return null;

            var newReleaseId = raw.NewReleaseId is { } id && ReleaseManifest.IsReleaseId(id) ? id : null;
            var mode = raw.Mode is "reload" or "restart" ? raw.Mode : null;
            return new SystemUpgradeProgress(raw.JobId, raw.Phase, newReleaseId, mode);
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException or IOException
            or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }
}
