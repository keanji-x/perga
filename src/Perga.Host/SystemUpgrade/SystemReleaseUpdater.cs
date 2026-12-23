using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Perga.Contracts;
using Perga.Host.Configuration;
using Perga.Kernel;

namespace Perga.Host.SystemUpgrade;

public sealed class SystemReleaseUpdater(PergaHostOptions options, ReleaseSnapshotManager snapshots,
    IGitHubReleaseClient github, SystemUpgradeController controller, TimeProvider time, OverlayReleaseChannel channel)
{
    private const string ArchiveName = "perga-release-linux-x64.tar.gz";
    private const string Sha256Name = ArchiveName + ".sha256";
    private const string ManifestName = "perga-release-linux-x64.manifest.json";
    private const string MissingAssets = "This release does not include a managed Linux x64 package and its SHA-256 file.";
    private const string SchemaDowngrade = "This release supports an older database schema. Use the deployment controller's rollback command.";
    private static readonly TimeSpan ManifestPreviewTimeout = TimeSpan.FromSeconds(5);

    public async Task<SystemReleaseCheckResponse> CheckAsync(CancellationToken ct)
    {
        var repo = options.ReleaseRepository;
        var release = await github.GetReleaseAsync(repo, tag: null, ct).ConfigureAwait(false);
        var current = snapshots.CurrentManifest;
        var currentId = current?.ReleaseId ?? snapshots.ReleaseId;
        var reason = ManagedInstallIssue();
        string[]? changed = null;
        bool? restartHost = null;
        bool? restartTermBridge = null;
        if (ReleaseManifest.IsReleaseId(release.Tag))
        {
            try
            {
                if (reason is null && (Asset(release, ArchiveName) is null || Asset(release, Sha256Name) is null))
                    reason = MissingAssets;
                if (reason is null && current is not null && await TryReadManifestPreviewAsync(release, ct).ConfigureAwait(false) is { } candidate)
                {
                    changed = candidate.ChangesFrom(current);
                    (restartHost, restartTermBridge) = RestartImpact(current, candidate);
                    if (candidate.SchemaVersion < current.SchemaVersion)
                        reason ??= SchemaDowngrade;
                }
            }
            catch (KernelException ex)
            {
                reason ??= ex.Message;
            }
        }
        else
        {
            reason ??= "This release tag is unsupported by the deployment controller.";
        }

        return new(currentId, options.Version, repo, release.Tag, release.Name,
            $"https://github.com/{repo}/releases/tag/{Uri.EscapeDataString(release.Tag)}", release.PublishedAt, release.Body,
            IsUpdateAvailable(current?.ReleaseId, options.Version, release.Tag), reason is null, reason, changed,
            restartHost, restartTermBridge, time.GetUtcNow().ToUnixTimeMilliseconds());
    }

    public async Task<SystemUpgradeHandoff> ApplyAsync(SystemReleaseApplyRequest request, CancellationToken ct)
    {
        if (!ReleaseManifest.IsReleaseId(request.Tag))
            throw KernelException.InvalidArgument("Invalid release tag.");
        if (ManagedInstallIssue() is { } reason)
            throw KernelException.Conflict(reason);
        var release = await github.GetReleaseAsync(options.ReleaseRepository, request.Tag, ct).ConfigureAwait(false);
        if (release.Tag != request.Tag)
            throw KernelException.Conflict("GitHub returned a different release tag.");

        var archive = Asset(release, ArchiveName) ?? throw KernelException.Conflict(MissingAssets);
        var checksum = Asset(release, Sha256Name) ?? throw KernelException.Conflict(MissingAssets);
        var bytes = await github.GetAssetAsync(checksum, 1024, ct).ConfigureAwait(false);
        var match = Regex.Match(Encoding.ASCII.GetString(bytes).Trim(),
            @"\A([0-9a-fA-F]{64})(?:[ \t]+\*?" + Regex.Escape(ArchiveName) + @")?\z");
        if (!match.Success)
            throw KernelException.Conflict("The release SHA-256 file is invalid.");

        var candidate = await TryReadManifestPreviewAsync(release, ct).ConfigureAwait(false);
        var current = snapshots.CurrentManifest;
        if (candidate is not null && current is not null && candidate.SchemaVersion < current.SchemaVersion)
            throw KernelException.Conflict(SchemaDowngrade);
        if (!request.RestartTermBridge &&
            (candidate is null || current is null || RestartImpact(current, candidate).Bridge))
            throw KernelException.PreconditionFailed("Confirm the terminal bridge restart before updating. Active terminal sessions will disconnect if it restarts.");

        // Let the controller finish launching the worker after it reserves the job.
        using var handoffCts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var digest = match.Groups[1].Value.ToLowerInvariant();
        if (channel.IsOverlay)
            return await channel.SubmitAsync(request.Tag, digest, request.RestartTermBridge, handoffCts.Token).ConfigureAwait(false);
        return await controller.ScheduleReleaseAsync(archive, digest, request.Tag,
            request.RestartTermBridge, handoffCts.Token).ConfigureAwait(false);
    }

    private (bool Host, bool Bridge) RestartImpact(ReleaseManifest current, ReleaseManifest candidate)
    {
        var bridge = current.Components["termBridge"] != candidate.Components["termBridge"];
        var host = bridge || current.Components["host"] != candidate.Components["host"] ||
            current.SchemaVersion != candidate.SchemaVersion;
        // An OverlayFS Host owns the bridge even when its binary hasn't changed.
        return (host, bridge || (channel.IsOverlay && host));
    }

    private string? ManagedInstallIssue()
    {
        if (!OperatingSystem.IsLinux() || RuntimeInformation.ProcessArchitecture != Architecture.X64)
            return "In-app updates require a managed Linux x64 installation.";
        if (options.InstallationRoot is not { } root)
            return "This instance is not managed by perga-ctl.";
        return File.Exists(Path.Combine(root, "bin", "perga_ctl.py")) ? channel.UnavailableReason : "The managed deployment controller is missing.";
    }

    private Uri? Asset(GitHubRelease release, string name)
    {
        var asset = release.Assets.FirstOrDefault(asset => asset.Name == name);
        if (asset is null)
            return null;

        var prefix = $"https://github.com/{options.ReleaseRepository}/releases/download/";
        var suffix = $"{release.Tag}/{name}";
        if (asset.DownloadUrl is not { } url || !url.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
            !url.AsSpan(prefix.Length).SequenceEqual(suffix))
            throw KernelException.Conflict("GitHub returned an unexpected release asset URL.");
        return new Uri(prefix + suffix);
    }

    private async Task<ReleaseManifest?> TryReadManifestPreviewAsync(GitHubRelease release, CancellationToken ct)
    {
        if (Asset(release, ManifestName) is not { } uri)
            return null;

        byte[] bytes;
        using var previewTimeout = new CancellationTokenSource(ManifestPreviewTimeout, time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, previewTimeout.Token);
        try
        {
            bytes = await github.GetAssetAsync(uri, 16 * 1024, linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return null;
        }
        catch (KernelException)
        {
            // Optional manifest preview failures (e.g., slow GitHub asset redirects)
            // degrade to unknown restart impact instead of disabling Pull & update;
            // perga-ctl still verifies the tarball SHA-256 and embedded manifest.
            return null;
        }

        try
        {
            var manifest = ReleaseManifest.Parse(bytes);
            if (manifest.ReleaseId == release.Tag)
                return manifest;
        }
        catch (KernelException ex) when (ex.Code == KernelErrorCode.InvalidArgument)
        {
            throw KernelException.Conflict("The release manifest is invalid.");
        }
        throw KernelException.Conflict("The release manifest does not match the release tag.");
    }

    private static bool IsUpdateAvailable(string? releaseId, string hostVersion, string latest)
    {
        if (releaseId is null && !hostVersion.StartsWith('v'))
            return true;
        if (TryVersion(releaseId ?? hostVersion, out var currentVersion) && TryVersion(latest, out var latestVersion))
            return latestVersion.CompareTo(currentVersion) > 0;
        return releaseId is null || !string.Equals(releaseId, latest, StringComparison.OrdinalIgnoreCase);
    }

    private static bool TryVersion(string value, out SemVer version)
    {
        const string identifier = @"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
        var match = Regex.Match(value,
            $@"\Av?(?<core>(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?:-(?<prerelease>{identifier}(?:\.{identifier})*))?\z");
        version = default;
        if (!match.Success)
            return false;

        var core = match.Groups["core"].Value.Split('.');
        var prerelease = match.Groups["prerelease"];
        version = new(core, prerelease.Success ? prerelease.Value.Split('.') : []);
        return true;
    }

    private readonly record struct SemVer(string[] Core, string[] Prerelease)
    {
        public int CompareTo(SemVer other)
        {
            for (var i = 0; i < Core.Length; i++)
            {
                var comparison = CompareNumeric(Core[i], other.Core[i]);
                if (comparison != 0) return comparison;
            }

            if (Prerelease.Length == 0 || other.Prerelease.Length == 0)
                return other.Prerelease.Length.CompareTo(Prerelease.Length);

            for (var i = 0; i < Math.Min(Prerelease.Length, other.Prerelease.Length); i++)
            {
                var left = Prerelease[i];
                var right = other.Prerelease[i];
                var leftNumeric = left.All(char.IsAsciiDigit);
                var rightNumeric = right.All(char.IsAsciiDigit);
                if (leftNumeric != rightNumeric) return leftNumeric ? -1 : 1;
                var comparison = leftNumeric ? CompareNumeric(left, right) : string.Compare(left, right, StringComparison.Ordinal);
                if (comparison != 0) return comparison;
            }

            return Prerelease.Length.CompareTo(other.Prerelease.Length);
        }

        private static int CompareNumeric(string left, string right)
        {
            var comparison = left.Length.CompareTo(right.Length);
            return comparison != 0 ? comparison : string.Compare(left, right, StringComparison.Ordinal);
        }
    }
}
