namespace Perga.Contracts;

public enum SessionSearchTrackKind { Track, Daily, Memory }

public sealed record SessionSearchItemDto(
    string SessionId,
    string TrackId,
    string AreaId,
    string? Title,
    string TrackTitle,
    string AreaName,
    bool IsLead,
    string Provider,
    string Status,
    long? ArchivedAtMs,
    long? TrackClosedAtMs,
    long UpdatedAtMs,
    SessionSearchTrackKind TrackKind,
    string? DailyDate,
    string? MemoryAreaId);

public sealed record SessionSearchPageDto(IReadOnlyList<SessionSearchItemDto> Items, string? NextCursor);
