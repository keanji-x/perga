using System.Text;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel;

public partial interface IPergaKernel
{
    Task<IReadOnlyList<TrackMailLinkDto>> ListTrackMailLinksAsync(string trackId, CancellationToken ct = default);
    Task<(TrackMailLinkDto Link, string Token)> CreateTrackMailLinkAsync(
        string trackId, string? label, string? creationKey, CancellationToken ct = default,
        string? linkId = null, string? token = null);
    Task<TrackMailLinkDto> RevokeTrackMailLinkAsync(string trackId, string linkId, CancellationToken ct = default);
    Task<ExternalMailLinkInfoDto> GetExternalMailLinkInfoAsync(string linkId, CancellationToken ct = default);
    Task<ExternalMailMessageDto> ReceiveExternalMailAsync(TrackMailLinkAccess access, SendExternalMailRequest request,
        string? idempotencyKey, CancellationToken ct = default);
    Task<ExternalMailMessagesPageDto> ListExternalMailAsync(string linkId, string? after, int limit, int waitMs, CancellationToken ct = default);
}

public sealed partial class PergaKernelService
{
    public Task<IReadOnlyList<TrackMailLinkDto>> ListTrackMailLinksAsync(string trackId, CancellationToken ct = default) =>
        Actors.GetOrActivate(trackId).ListTrackMailLinksAsync(ct);

    public Task<(TrackMailLinkDto Link, string Token)> CreateTrackMailLinkAsync(
        string trackId, string? label, string? creationKey, CancellationToken ct = default,
        string? linkId = null, string? token = null)
    {
        if (label?.Length > 80)
            throw KernelException.InvalidArgument("label must contain at most 80 characters.");
        if ((linkId is null) != (token is null))
            throw KernelException.InvalidArgument("linkId and token must be provided together.");
        if (linkId is not null && !TrackMailLinks.IsValidLinkId(linkId))
            throw KernelException.InvalidArgument("linkId must match mlink_<32 lowercase hex characters>.");
        if (token is not null && !TrackMailLinks.IsValidToken(token))
            throw KernelException.InvalidArgument("token must match pgm_<43 base64url characters>.");

        var normalizedLabel = label?.Trim() ?? "";
        var tokenHash = token is null ? null : TrackMailLinks.HashToken(token);
        var key = CreateKey("track_mail_link_create", trackId, creationKey,
            new { Label = normalizedLabel, LinkId = linkId, TokenHash = tokenHash });
        return Actors.GetOrActivate(trackId).CreateTrackMailLinkAsync(normalizedLabel, key, ct, linkId, token);
    }

    public Task<TrackMailLinkDto> RevokeTrackMailLinkAsync(string trackId, string linkId, CancellationToken ct = default) =>
        Actors.GetOrActivate(trackId).RevokeTrackMailLinkAsync(linkId, ct);

    public async Task<ExternalMailLinkInfoDto> GetExternalMailLinkInfoAsync(string linkId, CancellationToken ct = default)
    {
        var link = await RequireActiveMailLinkAsync(linkId, ct).ConfigureAwait(false);
        var messagesPath = TrackMailLinks.EndpointPath(linkId) + "/messages";
        return new(link.Id, link.Label, TrackStatus(link), new(messagesPath, messagesPath));
    }

    public async Task<ExternalMailMessageDto> ReceiveExternalMailAsync(
        TrackMailLinkAccess access, SendExternalMailRequest request, string? idempotencyKey, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(request.Summary) || request.Summary.Length > 200)
            throw KernelException.InvalidArgument("summary must contain 1 to 200 characters and include non-whitespace text.");
        if (string.IsNullOrWhiteSpace(request.Body))
            throw KernelException.InvalidArgument("body must include non-whitespace text.");
        if (Encoding.UTF8.GetByteCount(request.Body) > 65_536)
            throw new KernelException(KernelErrorCode.PayloadTooLarge, "body must contain at most 65,536 UTF-8 bytes.");
        if (request.Sender?.Length > 80)
            throw KernelException.InvalidArgument("sender must contain at most 80 characters.");

        var key = CreateKey("external_mail_send", access.Id, idempotencyKey, request);
        var mail = await Actors.GetOrActivate(access.TrackId).ReceiveExternalMailAsync(access.Id, request, key, ct).ConfigureAwait(false);
        return TrackMailLinks.ToExternalMessage(mail);
    }

    public async Task<ExternalMailMessagesPageDto> ListExternalMailAsync(
        string linkId, string? after, int limit, int waitMs, CancellationToken ct = default)
    {
        if (limit is < 1 or > TrackMailLinks.MaxPageSize)
            throw KernelException.InvalidArgument($"limit must be between 1 and {TrackMailLinks.MaxPageSize}.");
        if (waitMs is < 0 or > TrackMailLinks.MaxWaitMs)
            throw KernelException.InvalidArgument($"waitMs must be between 0 and {TrackMailLinks.MaxWaitMs}.");

        var startedAt = _timeProvider.GetTimestamp();
        var timeout = TimeSpan.FromMilliseconds(waitMs);
        using var subscription = waitMs > 0 ? Actors.MailLinkWaiters.TrySubscribe(linkId) : null;
        if (waitMs > 0 && subscription is null)
        {
            await RequireActiveMailLinkAsync(linkId, ct).ConfigureAwait(false);
            throw new KernelException(KernelErrorCode.RateLimited, "Too many concurrent long polls for this mail link.");
        }

        // The subscription captures its first signal under the hub lock, before the first query.
        var signal = subscription?.InitialSignal;
        while (true)
        {
            var mails = await _store.ListExternalMailAsync(linkId, after, limit + 1, ct).ConfigureAwait(false);
            var link = await RequireActiveMailLinkAsync(linkId, ct).ConfigureAwait(false);
            if (mails is null)
                throw KernelException.InvalidArgument("after must refer to a message in this mail link.");

            var remaining = timeout - _timeProvider.GetElapsedTime(startedAt);
            if (mails.Count > 0 || signal is null || remaining <= TimeSpan.Zero)
                return new(link.Id, TrackStatus(link), mails.Take(limit).Select(TrackMailLinks.ToExternalMessage).ToArray(), mails.Count > limit);

            try
            {
                await signal.WaitAsync(remaining, _timeProvider, ct).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                // Read once more to cover a write or revocation at the timeout boundary.
            }

            // Capture again before rereading SQLite so a concurrent commit cannot be missed.
            signal = subscription!.CaptureSignal();
        }
    }

    private async Task<TrackMailLinkAccess> RequireActiveMailLinkAsync(string linkId, CancellationToken ct) =>
        await _store.FindActiveTrackMailLinkAsync(linkId, ct).ConfigureAwait(false) ?? throw TrackMailLinks.Unauthorized();

    private static string TrackStatus(TrackMailLinkAccess link) => link.ClosedAtMs is null ? "open" : "closed";
}
