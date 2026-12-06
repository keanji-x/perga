using System.Text.Json.Serialization;

namespace Perga.Contracts;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record TrackMountSpecDto(
    [property: JsonRequired] string Name,
    [property: JsonRequired] string SourceTrackId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Path = null,
    [property: JsonRequired] TrackMountSource Source = TrackMountSource.Data);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record TrackMountInputDto(
    [property: JsonRequired] string Name,
    [property: JsonRequired] string SourceTrackId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Path = null,
    TrackMountSource Source = TrackMountSource.Data)
{
    public TrackMountSpecDto ToSpec() => new(Name, SourceTrackId, Path, Source);
}

public enum TrackMountSource
{
    Data,
    Val
}

public enum TrackMountStatus
{
    Ready,
    [JsonStringEnumMemberName("missing_track")] MissingTrack,
    [JsonStringEnumMemberName("missing_path")] MissingPath,
    Error
}

public sealed record TrackMountResolutionDto(
    string Name,
    string SourceTrackId,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Path,
    TrackMountStatus Status,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? SourceTitle = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? DataRev = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? UpdatedAtMs = null,
    bool SourceClosed = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Diagnostic = null,
    TrackMountSource Source = TrackMountSource.Data,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? ComputeRev = null);

public sealed record TrackMountsResult(
    bool Ok, IReadOnlyList<TrackMountSpecDto> Mounts, IReadOnlyList<TrackMountResolutionDto> Resolved);

public sealed record TrackMountsRequest([property: JsonRequired] IReadOnlyList<TrackMountInputDto> Mounts);
