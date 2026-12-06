using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private readonly TrackMailLinkWaiterHub _mailLinkWaiters;

    internal Task<IReadOnlyList<TrackMailLinkDto>> ListTrackMailLinksAsync(CancellationToken ct) =>
        EnqueueAsync<IReadOnlyList<TrackMailLinkDto>>(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var links = await _store.ListTrackMailLinksAsync(TrackId, ct).ConfigureAwait(false);
            return links.Select(TrackMailLinks.ToDto).ToArray();
        }, ct);

    internal Task<(TrackMailLinkDto Link, string Token)> CreateTrackMailLinkAsync(
        string label, ResourceCreationKey? key, CancellationToken ct, string? requestedLinkId = null, string? requestedToken = null) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            if (_memoryBinding is not null || _memoryAreaId is null)
                throw KernelException.Forbidden("System Tracks cannot create external mail links.");
            if (_track.ClosedAtMs is not null)
                throw TrackMailLinks.Closed();
            if (_deletingTrack || _closingTrack)
                throw KernelException.Conflict("Track teardown is already in progress.");

            var token = requestedToken ?? TrackMailLinks.NewToken();
            var linkId = requestedLinkId ?? $"mlink_{Guid.NewGuid():N}";
            var link = new TrackMailLink(linkId, TrackId, label, token[..10], NowMs());
            await _store.CreateTrackMailLinkAsync(link, TrackMailLinks.HashToken(token), key, ct).ConfigureAwait(false);
            return (TrackMailLinks.ToDto(link), token);
        }, ct);

    internal Task<TrackMailLinkDto> RevokeTrackMailLinkAsync(string linkId, CancellationToken ct) =>
        EnqueueAsync(async _ =>
        {
            await EnsureHydratedCoreAsync(ct).ConfigureAwait(false);
            var link = await _store.RevokeTrackMailLinkAsync(TrackId, linkId, NowMs(), ct).ConfigureAwait(false)
                ?? throw KernelException.NotFound("Mail link was not found on this Track.");
            _mailLinkWaiters.NotifyRevoked(linkId);
            return TrackMailLinks.ToDto(link);
        }, ct);

    internal Task<MailDto> ReceiveExternalMailAsync(string linkId, SendExternalMailRequest request, ResourceCreationKey? key, CancellationToken ct)
    {
        var mail = new MailDto($"mail_{Guid.NewGuid():N}", $"external:{linkId}", TrackId, request.Summary, request.Body,
            null, NowMs(), request.ReplyToMailId, linkId, MailDirections.ExternalIn, request.Sender);
        return ReceiveMailAsync(mail, ct, creationKey: key);
    }
}
