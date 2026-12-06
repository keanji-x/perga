using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

public sealed partial class SqliteTrackStore
{
    public Task CreateTrackMailLinkAsync(TrackMailLink link, string tokenHash, ResourceCreationKey? key, CancellationToken ct) =>
        _mailLinkRepository.CreateAsync(link, tokenHash, key, ct);

    public Task<IReadOnlyList<TrackMailLink>> ListTrackMailLinksAsync(string trackId, CancellationToken ct) =>
        _mailLinkRepository.ListAsync(trackId, ct);

    public Task<TrackMailLink?> RevokeTrackMailLinkAsync(string trackId, string linkId, long nowMs, CancellationToken ct) =>
        _mailLinkRepository.RevokeAsync(trackId, linkId, nowMs, ct);

    public Task<TrackMailLinkAccess?> FindActiveTrackMailLinkAsync(string linkId, CancellationToken ct) =>
        _mailLinkRepository.FindActiveByIdAsync(linkId, ct);

    public Task<TrackMailLinkAccess?> FindActiveTrackMailLinkByTokenHashAsync(string tokenHash, CancellationToken ct) =>
        _mailLinkRepository.FindActiveByHashAsync(tokenHash, ct);

    public Task<IReadOnlyList<MailDto>?> ListExternalMailAsync(string linkId, string? after, int limit, CancellationToken ct) =>
        _correspondenceRepository.ListExternalMailAsync(linkId, after, limit, ct);
}
