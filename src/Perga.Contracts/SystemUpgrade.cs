using System.Text.Json.Serialization;

namespace Perga.Contracts;

public sealed record SystemUpgradeProgress(string JobId, string Phase, string? NewReleaseId, string? Mode);
public sealed record SystemInfoDto(string ReleaseId, string WebBuildId, string HostBuildId,
    string BridgeBuildId, int SchemaVersion, bool Draining, int ActiveDispatches,
    SystemUpgradeProgress? UpgradeProgress = null, SystemUpgradeReceipt? UpgradeReceipt = null);
public sealed record SystemDrainRequest([property: JsonRequired] bool Draining);
public sealed record SystemDrainResponse(bool Draining, int ActiveDispatches);
public sealed record SystemReloadRequest([property: JsonRequired] string ReleaseId, [property: JsonRequired] string WebBuildId);
public sealed record SystemReloadResponse(string ReleaseId, string WebBuildId);
public sealed record SystemUpgradeStatusPayload(bool Draining, int ActiveDispatches, SystemUpgradeReceipt? Receipt = null);
public sealed record SystemUpgradeReceipt(string JobId, string? OldReleaseId, string? NewReleaseId,
    string Status, string? Error, string? RollbackError, string? NotifyTrackId, double FinishedAt,
    IReadOnlyList<string> Changed);
public sealed record SystemUpgradeHandoff(string JobId, string Status);

public sealed record SystemReleaseCheckResponse(string CurrentReleaseId, string CurrentVersion, string Repository,
    string LatestTag, string? ReleaseName, string HtmlUrl, string? PublishedAt, string? Body,
    bool UpdateAvailable, bool CanApply, string? CannotApplyReason, IReadOnlyList<string>? ChangedComponents,
    bool? RestartHost, bool? RestartTermBridge, long CheckedAtMs);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record SystemReleaseApplyRequest([property: JsonRequired] string Tag, bool RestartTermBridge = false);
