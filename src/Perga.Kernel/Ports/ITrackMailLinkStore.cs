using Perga.Contracts;

namespace Perga.Kernel.Ports;

public sealed record TrackMailLink(string Id, string TrackId, string Label, string TokenPrefix, long CreatedAtMs,
    long? LastUsedAtMs = null, long? RevokedAtMs = null, int MessageCount = 0);

public sealed record TrackMailLinkAccess(string Id, string TrackId, string Label, long? ClosedAtMs);

public interface ITrackMailLinkStore
{
    Task CreateTrackMailLinkAsync(TrackMailLink link, string tokenHash, ResourceCreationKey? key, CancellationToken ct);
    Task<IReadOnlyList<TrackMailLink>> ListTrackMailLinksAsync(string trackId, CancellationToken ct);
    Task<TrackMailLink?> RevokeTrackMailLinkAsync(string trackId, string linkId, long nowMs, CancellationToken ct);
    Task<TrackMailLinkAccess?> FindActiveTrackMailLinkAsync(string linkId, CancellationToken ct);
    Task<TrackMailLinkAccess?> FindActiveTrackMailLinkByTokenHashAsync(string tokenHash, CancellationToken ct);

    // A null result means the cursor is outside this thread or was deleted.
    Task<IReadOnlyList<MailDto>?> ListExternalMailAsync(string linkId, string? after, int limit, CancellationToken ct);
}
